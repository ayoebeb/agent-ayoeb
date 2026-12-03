package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/signal"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

const diskPollInterval = time.Second

type diskOptions struct {
	json, refresh, cancel, temp bool
	project                     string
}

func newDiskCommand(ctx *commandContext) *cobra.Command {
	var opts diskOptions
	cmd := &cobra.Command{
		Use:   "disk",
		Short: "Show what uses the disk: worktrees, caches and AO's own files (read-only)",
		Long: "Show what uses the disk: every worktree with its session, git state and why it may or may not go,\n" +
			"plus package caches, AO's temp leftovers, database, log and artifacts.\n\n" +
			"The report deletes and changes nothing; only `ao disk clean --apply` removes anything (old Go build cache entries).\n" +
			"The daemon measures at low priority and keeps the last report;\n" +
			"measuring can take several minutes.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return ctx.runDisk(cmd, opts) },
	}
	cmd.Flags().BoolVar(&opts.json, "json", false, "Output the report as JSON")
	cmd.Flags().BoolVar(&opts.refresh, "refresh", false, "Measure again instead of showing the last report")
	cmd.Flags().BoolVar(&opts.cancel, "cancel", false, "Cancel a running measurement")
	cmd.Flags().StringVarP(&opts.project, "project", "p", "", "Show one project's worktrees only")
	cmd.Flags().BoolVar(&opts.temp, "temp", false, "List old leftovers (temp folders, the pre-rotation log) and why each is a candidate; nothing is removed")
	cmd.MarkFlagsMutuallyExclusive("temp", "project")
	cmd.AddCommand(newDiskCleanCommand(ctx))
	return cmd
}

func (c *commandContext) runDisk(cmd *cobra.Command, opts diskOptions) error {
	ctx := cmd.Context()
	var state disk.State
	if opts.cancel {
		if err := c.deleteJSON(ctx, "disk-report", &state); err != nil {
			return err
		}
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "No disk report is running now.")
		return err
	}
	if err := c.getJSON(ctx, "disk-report", &state); err != nil {
		return err
	}
	if !state.Running && (opts.refresh || state.Report == nil) {
		// Each answer is decoded afresh: a field it omits must not keep the
		// previous one's value.
		var started disk.State
		if err := c.postJSON(ctx, "disk-report", nil, &started); err != nil {
			return err
		}
		state = started
	}
	if state.Running {
		started := state.StartedAt
		var err error
		if state, err = c.waitForDiskReport(ctx, cmd.ErrOrStderr(), state); err != nil {
			return err
		}
		// The daemon keeps the previous report beside a failure, so check how
		// the run that was waited for ended before showing any.
		if state.Error != "" {
			return fmt.Errorf("the disk report failed: %s", state.Error)
		}
		if state.Report == nil || (started != nil && state.Report.GeneratedAt.Before(*started)) {
			return errors.New("the disk report was cancelled")
		}
	}
	if state.Report == nil {
		if state.Error != "" {
			return fmt.Errorf("the disk report failed: %s", state.Error)
		}
		return errors.New("there is no disk report")
	}
	report := *state.Report
	if opts.temp {
		if opts.json {
			return writeJSON(cmd.OutOrStdout(), report.Leftovers)
		}
		return writeDiskLeftovers(cmd.OutOrStdout(), report)
	}
	if opts.project != "" {
		report = filterDiskReport(report, opts.project)
	}
	if opts.json {
		return writeJSON(cmd.OutOrStdout(), report)
	}
	return writeDiskReport(cmd.OutOrStdout(), report, opts.project, c.deps.Now())
}

// waitForDiskReport polls until the run ends. Interrupting the command cancels
// the run.
func (c *commandContext) waitForDiskReport(ctx context.Context, progress io.Writer, state disk.State) (disk.State, error) {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt)
	defer stop()
	_, _ = fmt.Fprintln(progress, "Measuring the disk at low priority (Ctrl-C cancels)...")
	for state.Running {
		select {
		case <-ctx.Done():
		case <-time.After(diskPollInterval):
			var next disk.State
			switch err := c.getJSON(ctx, "disk-report", &next); {
			case err == nil:
				state = next
			case ctx.Err() == nil:
				return state, err
			}
		}
		if ctx.Err() != nil {
			return c.cancelDiskReport(ctx)
		}
	}
	return state, nil
}

// cancelDiskReport stops the run after the command was interrupted.
func (c *commandContext) cancelDiskReport(ctx context.Context) (disk.State, error) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), commandTimeout)
	defer cancel()
	var state disk.State
	if err := c.deleteJSON(cleanup, "disk-report", &state); err != nil {
		return state, err
	}
	return state, ctx.Err()
}

func filterDiskReport(report disk.Report, project string) disk.Report {
	rows := []disk.Worktree{}
	var totals disk.Totals
	for _, w := range report.Worktrees {
		if w.ProjectID != project {
			continue
		}
		rows = append(rows, w)
		totals.Worktrees++
		totals.WorktreeBytes += w.Bytes
		totals.RebuildableBytes += w.RebuildableBytes
		if !w.Known {
			totals.UnknownWorktrees++
			totals.UnknownBytes += w.Bytes
		}
		if w.Verdict == disk.VerdictYes {
			totals.RemovableBytes += w.Bytes
		}
	}
	report.Worktrees, report.Totals = rows, totals
	report.Caches, report.Temp, report.Data, report.Database = []disk.Item{}, []disk.Item{}, []disk.Item{}, nil
	report.Leftovers = []disk.Leftover{}
	return report
}

// diskBytes uses 1 GB = 1000^3 bytes.
func diskBytes(n int64) string {
	switch {
	case n >= 1e9:
		return fmt.Sprintf("%.2f GB", float64(n)/1e9)
	case n >= 1e6:
		return fmt.Sprintf("%.0f MB", float64(n)/1e6)
	case n >= 1e3:
		return fmt.Sprintf("%.0f kB", float64(n)/1e3)
	}
	return fmt.Sprintf("%d B", n)
}

// sizeText marks a size that is only a lower bound.
func sizeText(n int64, unknown bool) string {
	switch {
	case unknown && n == 0:
		return "unknown"
	case unknown:
		return ">= " + diskBytes(n)
	}
	return diskBytes(n)
}

var diskRuleText = map[disk.Rule]string{
	disk.RuleMissing:       "the directory is gone",
	disk.RuleOrchestrator:  "orchestrator session is open",
	disk.RuleLiveAgent:     "an agent is running",
	disk.RuleReviewer:      "a reviewer is running",
	disk.RuleTerminal:      "a terminal is open",
	disk.RuleProcess:       "a process runs from it",
	disk.RuleSessionOpen:   "session is not terminated",
	disk.RuleOwnerOpen:     "its likely owner is not terminated",
	disk.RuleGitLocked:     "git worktree is locked",
	disk.RuleNotAWorktree:  "not a git worktree",
	disk.RuleGitUnknown:    "git state unreadable",
	disk.RuleChanged:       "uncommitted changes",
	disk.RuleUntracked:     "untracked files",
	disk.RuleDetached:      "detached HEAD",
	disk.RuleRemoteUnknown: "could not tell if it was pushed",
	disk.RuleUnpushed:      "commits not on the remote",
	disk.RuleLocalFiles:    "has .env, local settings or database files",
	disk.RulePRNotMerged:   "PR not merged",
	disk.RuleNoPR:          "No PR",
	disk.RulePRUnknown:     "PR state unknown",
	disk.RuleUnreadable:    "some files could not be read",
	disk.RuleNotInMergedPR: "commits not in a merged PR",
	disk.RuleFactsUnknown:  "running processes or sessions unknown",
	disk.RulePackageFiles:  "only package-shipped settings files in node_modules",
}

func diskSessionText(w disk.Worktree) string {
	switch {
	case w.Known:
		return w.SessionID + " " + w.SessionState
	case w.OwnerSessionID != "":
		return fmt.Sprintf("unknown to AO (probably %s, %s)", w.OwnerSessionID, w.OwnerState)
	}
	return "unknown to AO"
}

func diskGitText(g disk.GitState) string {
	var parts []string
	switch g.Status {
	case disk.GitNone:
		return "-"
	case disk.GitUnknown:
		parts = append(parts, "unknown")
	case disk.GitClean:
		parts = append(parts, "clean")
	}
	if g.Changed > 0 {
		parts = append(parts, fmt.Sprintf("%d changed", g.Changed))
	}
	if g.Untracked > 0 {
		parts = append(parts, fmt.Sprintf("%d untracked", g.Untracked))
	}
	switch {
	case g.Status == disk.GitUnknown:
	case g.UnpushedUnknown:
		parts = append(parts, "push state unknown")
	case g.Unpushed > 0:
		parts = append(parts, fmt.Sprintf("%d unpushed", g.Unpushed))
	}
	if g.Detached {
		parts = append(parts, "detached")
	}
	if g.Locked {
		parts = append(parts, "locked")
	}
	return strings.Join(parts, ", ")
}

func diskVerdictText(w disk.Worktree) string {
	reason := diskRuleText[w.Rule]
	if w.Rule == disk.RuleProcess && len(w.Processes) > 0 {
		reason += ": " + w.Processes[0]
	}
	if w.Rule == disk.RulePRNotMerged {
		var open []string
		for _, pr := range w.PullRequests {
			if pr.State != "merged" {
				open = append(open, fmt.Sprintf("#%d %s", pr.Number, pr.State))
			}
		}
		reason += " (" + strings.Join(open, ", ") + ")"
	}
	if w.Rule == disk.RulePackageFiles {
		reason += fmt.Sprintf(" (%d)", w.PackageFiles)
	}
	if reason == "" {
		return string(w.Verdict)
	}
	return string(w.Verdict) + ": " + reason
}

// writeDiskReasons totals the worktrees per verdict and reason, largest first.
func writeDiskReasons(out io.Writer, worktrees []disk.Worktree) error {
	type total struct {
		reason string
		bytes  int64
		count  int
	}
	totals := map[string]*total{}
	for _, w := range worktrees {
		reason := "may go"
		if w.Verdict != disk.VerdictYes {
			reason = string(w.Verdict) + ": " + diskRuleText[w.Rule]
		}
		if totals[reason] == nil {
			totals[reason] = &total{reason: reason}
		}
		totals[reason].bytes += w.Bytes
		totals[reason].count++
	}
	if len(totals) == 0 {
		return nil
	}
	sorted := slices.SortedFunc(maps.Values(totals), func(a, b *total) int {
		return cmp.Or(cmp.Compare(b.bytes, a.bytes), strings.Compare(a.reason, b.reason))
	})
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "\nBy reason")
	for _, t := range sorted {
		noun := "worktrees"
		if t.count == 1 {
			noun = "worktree"
		}
		_, _ = fmt.Fprintf(table, "  %s\t%s\t%d %s\n", t.reason, diskBytes(t.bytes), t.count, noun)
	}
	return table.Flush()
}

// writeDiskLeftovers is `ao disk --temp`: what takes space, and what a cleanup
// would do with each. AO has no cleanup; this is the dry run, to act on by hand.
func writeDiskLeftovers(out io.Writer, report disk.Report) error {
	var b strings.Builder
	fmt.Fprintf(&b, "Measured %s. Nothing is removed; CLEANUP says what a cleanup would do.\n\n",
		report.GeneratedAt.Local().Format("2006-01-02 15:04"))
	var total int64
	table := tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "SIZE\tLAST CHANGE\tPATH\tCLEANUP\tWHY")
	for _, item := range report.Leftovers {
		changed := "-"
		if item.LastChanged != nil {
			changed = item.LastChanged.Local().Format("2006-01-02")
		}
		total += item.Bytes
		cleanup := "would remove"
		if item.Cleanup != disk.CleanupWouldRemove {
			cleanup = "kept: " + item.KeptBecause
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\n", sizeText(item.Bytes, item.SizeUnknown), changed, item.Path, cleanup, item.Reason)
	}
	if err := table.Flush(); err != nil {
		return err
	}
	fmt.Fprintf(&b, "\n%d candidates, %s.\n", len(report.Leftovers), diskBytes(total))
	for _, warning := range report.Warnings {
		fmt.Fprintf(&b, "Warning: %s\n", warning)
	}
	_, err := io.WriteString(out, b.String())
	return err
}

func writeDiskReport(out io.Writer, report disk.Report, project string, now time.Time) error {
	var b strings.Builder
	fmt.Fprintf(&b, "Measured %s (%s ago). `ao disk --refresh` measures again.\n\n",
		report.GeneratedAt.Local().Format("2006-01-02 15:04"), now.Sub(report.GeneratedAt).Round(time.Minute))

	table := tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "PROJECT\tDIRECTORY\tSIZE\tREBUILDABLE\tSESSION\tGIT\tLAST ACTIVITY\tMAY GO")
	for _, w := range report.Worktrees {
		last := "-"
		if w.LastActivity != nil {
			last = w.LastActivity.Local().Format("2006-01-02")
		}
		name := w.Name
		if w.Outside {
			name = w.Path
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", w.ProjectID, name,
			sizeText(w.Bytes, w.SizeUnknown), diskBytes(w.RebuildableBytes),
			diskSessionText(w), diskGitText(w.Git), last, diskVerdictText(w))
	}
	if err := table.Flush(); err != nil {
		return err
	}

	t := report.Totals
	fmt.Fprintf(&b, "\n%d worktrees, %s (rebuildable %s). Unknown to AO: %d, %s. May go: %s.\n",
		t.Worktrees, diskBytes(t.WorktreeBytes), diskBytes(t.RebuildableBytes),
		t.UnknownWorktrees, diskBytes(t.UnknownBytes), diskBytes(t.RemovableBytes))
	if err := writeDiskReasons(&b, report.Worktrees); err != nil {
		return err
	}

	if project == "" {
		items := tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
		section := func(title string, list []disk.Item) {
			if len(list) == 0 {
				return
			}
			_, _ = fmt.Fprintf(items, "\n%s\n", title)
			for _, item := range list {
				_, _ = fmt.Fprintf(items, "  %s\t%s\t%s\n", item.Key, sizeText(item.Bytes, item.SizeUnknown), item.Path)
			}
		}
		section("Caches", report.Caches)
		section("AO leftovers in temp", report.Temp)
		section("AO data", report.Data)
		if db := report.Database; db != nil {
			_, _ = fmt.Fprintf(items, "\nDatabase\t%s\t%s\n", diskBytes(db.Bytes), db.Path)
			for _, tbl := range db.Tables {
				_, _ = fmt.Fprintf(items, "  %s\tabout %s\t%d rows\n", tbl.Name, diskBytes(tbl.ApproxBytes), tbl.Rows)
			}
		}
		if err := items.Flush(); err != nil {
			return err
		}
	}
	if v := report.Disk; v != nil {
		fmt.Fprintf(&b, "\nFree on disk: %s of %s\n", diskBytes(v.FreeBytes), diskBytes(v.TotalBytes))
	}
	for _, warning := range report.Warnings {
		fmt.Fprintf(&b, "Warning: %s\n", warning)
	}
	_, err := io.WriteString(out, b.String())
	return err
}
