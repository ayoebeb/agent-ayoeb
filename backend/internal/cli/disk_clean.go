package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

// applyDiskCleanupRequest is the body of POST /disk-cleanup/apply.
type applyDiskCleanupRequest struct {
	PlanID string `json:"planId"`
}

type diskCleanOptions struct {
	apply        string
	json, cancel bool
}

func newDiskCleanCommand(ctx *commandContext) *cobra.Command {
	var opts diskCleanOptions
	cmd := &cobra.Command{
		Use:   "clean",
		Short: "Show what a disk cleanup would remove, or apply that plan",
		Long: "Without flags this is a dry run: it measures, prints what a cleanup would remove and what it\n" +
			"keeps, and removes nothing. The plan has an id and can be applied for one hour:\n\n" +
			"  ao disk clean --apply <plan id>\n\n" +
			"Applying removes only items of that plan that still pass a fresh check. A plan can hold:\n" +
			"  - worktrees of ended sessions whose pull requests are all merged, with nothing uncommitted,\n" +
			"    untracked, unpushed or locally configured in them (branches stay);\n" +
			"  - the oldest entries of AO's shared Go build cache, down to its limit, while no Go build runs;\n" +
			"  - raw provider events of sessions that ended more than 7 days ago (chats stay);\n" +
			"  - free space inside the database file, returned to the disk in small steps.\n\n" +
			"Every removal is written to disk-cleanup.log in AO's data directory. Nothing runs by itself.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return ctx.runDiskClean(cmd, opts) },
	}
	cmd.Flags().StringVar(&opts.apply, "apply", "", "Remove the items of this plan that still pass every check")
	cmd.Flags().BoolVar(&opts.json, "json", false, "Output as JSON")
	cmd.Flags().BoolVar(&opts.cancel, "cancel", false, "Stop a running plan or cleanup")
	cmd.MarkFlagsMutuallyExclusive("apply", "cancel")
	return cmd
}

func (c *commandContext) runDiskClean(cmd *cobra.Command, opts diskCleanOptions) error {
	ctx := cmd.Context()
	var state disk.CleanState
	if opts.cancel {
		if err := c.deleteJSON(ctx, "disk-cleanup", &state); err != nil {
			return err
		}
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "No disk cleanup is running now.")
		return err
	}
	if opts.apply != "" {
		if err := c.postJSON(ctx, "disk-cleanup/apply", applyDiskCleanupRequest{PlanID: opts.apply}, &state); err != nil {
			return err
		}
		state, err := c.waitForDiskCleanup(ctx, cmd.ErrOrStderr(), "Cleaning up (Ctrl-C stops; what is removed stays removed)...", state)
		if err != nil {
			return err
		}
		if state.Result != nil {
			if opts.json {
				err = writeJSON(cmd.OutOrStdout(), state.Result)
			} else {
				err = writeDiskCleanResult(cmd.OutOrStdout(), *state.Result)
			}
			if err != nil {
				return err
			}
		}
		switch {
		case state.Error != "":
			return fmt.Errorf("the cleanup stopped: %s", state.Error)
		case state.Result == nil:
			return errors.New("the cleanup left no result")
		}
		return nil
	}

	if err := c.postJSON(ctx, "disk-cleanup", nil, &state); err != nil {
		return err
	}
	if state.Running && state.Phase == disk.CleanApplying {
		return errors.New("a cleanup is running now; try again when it has finished")
	}
	state, err := c.waitForDiskCleanup(ctx, cmd.ErrOrStderr(), "Measuring for a cleanup plan; nothing is removed (Ctrl-C cancels)...", state)
	if err != nil {
		return err
	}
	switch {
	case state.Error != "":
		return fmt.Errorf("no cleanup plan: %s", state.Error)
	case state.Plan == nil:
		return errors.New("no cleanup plan: it was cancelled")
	case opts.json:
		return writeJSON(cmd.OutOrStdout(), state.Plan)
	}
	return writeDiskCleanPlan(cmd.OutOrStdout(), *state.Plan)
}

// waitForDiskCleanup polls until the run ends. Interrupting the command cancels
// it.
func (c *commandContext) waitForDiskCleanup(ctx context.Context, progress io.Writer, message string, state disk.CleanState) (disk.CleanState, error) {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt)
	defer stop()
	if state.Running {
		_, _ = fmt.Fprintln(progress, message)
	}
	for state.Running {
		select {
		case <-ctx.Done():
		case <-time.After(diskPollInterval):
			var next disk.CleanState
			switch err := c.getJSON(ctx, "disk-cleanup", &next); {
			case err == nil:
				state = next
			case ctx.Err() == nil:
				return state, err
			}
		}
		if ctx.Err() != nil {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), commandTimeout)
			defer cancel()
			var stopped disk.CleanState
			if err := c.deleteJSON(cleanup, "disk-cleanup", &stopped); err != nil {
				return stopped, err
			}
			return stopped, ctx.Err()
		}
	}
	return state, nil
}

var diskCleanKinds = map[disk.CleanKind]string{
	disk.CleanWorktree:       "worktree",
	disk.CleanGoCache:        "go build cache",
	disk.CleanDatabaseEvents: "database events",
	disk.CleanDatabaseSpace:  "database space",
}

func writeDiskCleanPlan(out io.Writer, plan disk.CleanPlan) error {
	var b strings.Builder
	if len(plan.Items) == 0 {
		b.WriteString("Dry run: a cleanup would remove nothing.\n")
	} else {
		fmt.Fprintf(&b, "Dry run, nothing was removed. A cleanup would free about %s:\n\n", diskBytes(plan.FreesBytes))
		table := tabwriter.NewWriter(&b, 0, 4, 2, ' ', 0)
		_, _ = fmt.Fprintln(table, "WHAT\tSIZE\tCOUNT\tWHERE\tWHY")
		for _, item := range plan.Items {
			_, _ = fmt.Fprintf(table, "%s\t%s\t%d\t%s\t%s\n", diskCleanKinds[item.Kind], diskBytes(item.Bytes), item.Count, item.Path, item.Reason)
		}
		if err := table.Flush(); err != nil {
			return err
		}
	}
	if len(plan.Kept) > 0 {
		b.WriteString("\nKept:\n")
		kept := slices.Clone(plan.Kept)
		slices.SortStableFunc(kept, func(a, c disk.CleanKept) int { return cmp.Compare(c.Bytes, a.Bytes) })
		table := tabwriter.NewWriter(&b, 0, 4, 2, ' ', 0)
		for _, entry := range kept {
			size := "-"
			if entry.Bytes > 0 {
				size = diskBytes(entry.Bytes)
			}
			_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\n", diskCleanKinds[entry.Kind], size, entry.Path, entry.Reason)
		}
		if err := table.Flush(); err != nil {
			return err
		}
	}
	if len(plan.Items) > 0 {
		fmt.Fprintf(&b, "\nTo remove these (plan valid until %s):\n  ao disk clean --apply %s\n",
			plan.ExpiresAt.Local().Format("15:04"), plan.ID)
		fmt.Fprintf(&b, "Every removal is logged in %s\n", plan.LogPath)
	}
	_, err := io.WriteString(out, b.String())
	return err
}

func writeDiskCleanResult(out io.Writer, result disk.CleanResult) error {
	var b strings.Builder
	fmt.Fprintf(&b, "Freed about %s.\n\n", diskBytes(result.FreedBytes))
	table := tabwriter.NewWriter(&b, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "WHAT\tRESULT\tSIZE\tCOUNT\tWHERE\tLEFT BEHIND")
	for _, outcome := range result.Outcomes {
		verb := "skipped"
		if outcome.Removed {
			verb = "removed"
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%d\t%s\t%s\n",
			diskCleanKinds[outcome.Kind], verb, diskBytes(outcome.Bytes), outcome.Count, outcome.Path, outcome.Skipped)
	}
	if err := table.Flush(); err != nil {
		return err
	}
	fmt.Fprintf(&b, "\nLog: %s\n", result.LogPath)
	_, err := io.WriteString(out, b.String())
	return err
}
