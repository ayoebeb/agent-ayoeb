package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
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
		Short: "Show what a trim of the Go build cache would remove, or apply that plan",
		Long: "Trims AO's shared Go build cache to its size limit (Settings, General, Storage). It is\n" +
			"the folder the launcher names in AO_GOCACHE; without one there is nothing to trim.\n\n" +
			"Without flags this is a dry run: it prints what would be removed and removes nothing.\n" +
			"The plan has an id and can be applied for one hour:\n\n" +
			"  ao disk clean --apply <plan id>\n\n" +
			"Applying removes the oldest entries of that plan that were not used since, down to the\n" +
			"limit. It does not remove while a Go build runs, but it checks for one every 2 seconds,\n" +
			"not continuously: a build that starts during the trim can fail once and then rebuild.\n" +
			" Each removal is written to disk-cleanup.log in\n" +
			"AO's data directory before it happens; if that cannot be written, the trim stops.\n" +
			"Nothing runs by itself, and nothing else on the disk is removed.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return ctx.runDiskClean(cmd, opts) },
	}
	cmd.Flags().StringVar(&opts.apply, "apply", "", "Remove the items of this plan that still pass every check")
	cmd.Flags().BoolVar(&opts.json, "json", false, "Output as JSON")
	cmd.Flags().BoolVar(&opts.cancel, "cancel", false, "Stop the plan or cleanup running now, whoever started it")
	cmd.MarkFlagsMutuallyExclusive("apply", "cancel")
	return cmd
}

func (c *commandContext) runDiskClean(cmd *cobra.Command, opts diskCleanOptions) error {
	ctx := cmd.Context()
	var state disk.CleanState
	if opts.cancel {
		if err := c.getJSON(ctx, "disk-cleanup", &state); err != nil {
			return err
		}
		if !state.Running {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), "No disk cleanup is running.")
			return err
		}
		var stopped disk.CleanState
		if err := c.deleteJSON(ctx, diskCleanupPath(state.OperationID), &stopped); err != nil {
			return err
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "Stopped disk cleanup %s.\n", state.OperationID)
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
	state, err := c.waitForDiskCleanup(ctx, cmd.ErrOrStderr(), "Checking the Go build cache; nothing is removed (Ctrl-C cancels)...", state)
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

// diskCleanupPath addresses one cleanup operation.
func diskCleanupPath(operation string) string {
	return "disk-cleanup?operation=" + url.QueryEscape(operation)
}

// waitForDiskCleanup polls the operation this command started until it ends.
// Interrupting the command cancels that operation and no other.
func (c *commandContext) waitForDiskCleanup(ctx context.Context, progress io.Writer, message string, state disk.CleanState) (disk.CleanState, error) {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt)
	defer stop()
	operation := state.OperationID
	if state.Running {
		if operation == "" {
			return state, errors.New("the daemon did not name the cleanup operation; update and restart AO")
		}
		_, _ = fmt.Fprintln(progress, message)
	}
	for state.Running {
		select {
		case <-ctx.Done():
		case <-time.After(diskPollInterval):
			var next disk.CleanState
			switch err := c.getJSON(ctx, diskCleanupPath(operation), &next); {
			case err == nil:
				state = next
			case ctx.Err() == nil:
				return state, err
			}
		}
		if ctx.Err() != nil {
			return c.cancelDiskCleanup(ctx, operation)
		}
	}
	return state, nil
}

// cancelDiskCleanup stops that operation after the command was interrupted.
func (c *commandContext) cancelDiskCleanup(ctx context.Context, operation string) (disk.CleanState, error) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), commandTimeout)
	defer cancel()
	var stopped disk.CleanState
	if err := c.deleteJSON(cleanup, diskCleanupPath(operation), &stopped); err != nil {
		return stopped, err
	}
	return stopped, ctx.Err()
}

var diskCleanKinds = map[disk.CleanKind]string{disk.CleanGoCache: "go build cache"}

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
