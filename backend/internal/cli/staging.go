package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// The staging DTOs mirror the daemon's /projects/{projectId}/staging bodies.
type stagingSyncRequest struct {
	Workers []string `json:"workers,omitempty"`
	PRs     []int    `json:"prs,omitempty"`
	Fresh   bool     `json:"fresh,omitempty"`
}

type stagingStartRequest struct {
	Configuration string `json:"configuration,omitempty"`
}

type stagingSyncDTO struct {
	Branch    string `json:"branch"`
	Workspace string `json:"workspace"`
	Repos     []struct {
		Path   string `json:"path"`
		Base   string `json:"base"`
		Head   string `json:"head"`
		Merged []struct {
			Source string `json:"source"`
			Commit string `json:"commit"`
			Result string `json:"result"`
		} `json:"merged"`
	} `json:"repos"`
	Warnings []string `json:"warnings"`
}

type stagingStatusDTO struct {
	Branch                string `json:"branch"`
	OrchestratorSessionID string `json:"orchestratorSessionId"`
	Workspace             string `json:"workspace"`
	Repos                 []struct {
		Path          string   `json:"path"`
		CurrentBranch string   `json:"currentBranch"`
		Head          string   `json:"head"`
		Includes      []string `json:"includes"`
	} `json:"repos"`
	Server previewServerStatusDTO `json:"server"`
}

func newStagingCommand(ctx *commandContext) *cobra.Command {
	var project string
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "staging",
		Short: "Merge finished work into the orchestrator's staging worktree and run it for testing",
		Long: "Staging is the project orchestrator's worktree on a local staging branch that is\n" +
			"never pushed. All work comes together there, its servers run there, and it is\n" +
			"where a person tests before anything counts as done.\n\n" +
			"Only the project's orchestrator runs sync, start and stop; they are refused\n" +
			"anywhere else, so ask the orchestrator. `ao staging status` works anywhere, and\n" +
			"Live in the app stops or restarts the staging server. Workers report done and\n" +
			"ask for testing.",
		Example: `  ao staging sync --worker my-project-7
  ao staging sync --pr 42
  ao staging start web
  ao staging status
  ao staging stop`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	cmd.PersistentFlags().StringVarP(&project, "project", "p", "", "project id (default: this session's or this directory's project)")
	cmd.PersistentFlags().BoolVar(&jsonOutput, "json", false, "print JSON")

	var workers []string
	var prs []int
	var fresh bool
	sync := &cobra.Command{
		Use:   "sync",
		Short: "Update staging from the default branch and merge chosen workers or PRs",
		Long: "Update staging from the default branch and merge the committed work of the chosen\n" +
			"workers, or the heads of the chosen PRs. Earlier merges stay unless --fresh is\n" +
			"given. A conflict leaves staging unchanged and names what conflicted; it is never\n" +
			"resolved automatically.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, err := ctx.stagingPath(cmd.Context(), project)
			if err != nil {
				return err
			}
			for _, number := range prs {
				if number <= 0 {
					return usageError{errors.New("--pr must be a positive PR number")}
				}
			}
			var out stagingSyncDTO
			// Fetching a large repository can outlast the ordinary call budget.
			if err := ctx.postStaging(cmd.Context(), path+"/sync", stagingSyncRequest{Workers: workers, PRs: prs, Fresh: fresh}, &out, 0); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), out)
			}
			return writeStagingSync(cmd.OutOrStdout(), out)
		},
	}
	sync.Flags().StringArrayVar(&workers, "worker", nil, "worker session to merge (repeatable)")
	sync.Flags().IntSliceVar(&prs, "pr", nil, "PR number to merge (repeatable)")
	sync.Flags().BoolVar(&fresh, "fresh", false, "rebuild staging from the default branch, dropping earlier merges")

	start := &cobra.Command{
		Use:   "start [configuration]",
		Short: "Run a .ao/launch.json configuration from the staging worktree",
		Args:  atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			path, err := ctx.stagingPath(cmd.Context(), project)
			if err != nil {
				return err
			}
			var in stagingStartRequest
			if len(args) == 1 {
				in.Configuration = args[0]
			}
			var out previewServerStatusDTO
			if err := ctx.postStaging(cmd.Context(), path+"/start", in, &out, 0); err != nil {
				return err
			}
			return writePreviewServerStatus(cmd.OutOrStdout(), out, jsonOutput)
		},
	}
	stop := &cobra.Command{
		Use:   "stop",
		Short: "Stop the staging server",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, err := ctx.stagingPath(cmd.Context(), project)
			if err != nil {
				return err
			}
			var out previewServerStatusDTO
			if err := ctx.postStaging(cmd.Context(), path+"/stop", struct{}{}, &out, commandTimeout); err != nil {
				return err
			}
			return writePreviewServerStatus(cmd.OutOrStdout(), out, jsonOutput)
		},
	}
	status := &cobra.Command{
		Use:   "status",
		Short: "Show what staging holds and whether its server runs",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, err := ctx.stagingPath(cmd.Context(), project)
			if err != nil {
				return err
			}
			var out stagingStatusDTO
			if err := ctx.getJSON(cmd.Context(), path, &out); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), out)
			}
			return writeStagingStatus(cmd.OutOrStdout(), out)
		},
	}
	cmd.AddCommand(sync, start, stop, status)
	return cmd
}

// postStaging sends a staging write with this agent session's credential. Only
// the project's orchestrator is admitted; without a credential the daemon's
// refusal says to ask it. A zero timeout lets a fetch or a slow server start
// finish.
func (c *commandContext) postStaging(ctx context.Context, path string, body, out any, timeout time.Duration) error {
	headers := map[string]string{}
	if capability := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY")); capability != "" {
		headers[browserCapabilityHeader] = capability
	}
	return c.doJSONPathWithHeadersAndTimeout(ctx, http.MethodPost, "/api/v1/"+path, body, out, headers, timeout)
}

func (c *commandContext) stagingPath(ctx context.Context, explicit string) (string, error) {
	project, err := c.resolveSpawnProject(ctx, explicit)
	if err != nil {
		return "", err
	}
	return "projects/" + url.PathEscape(project.ID) + "/staging", nil
}

func writeStagingSync(out io.Writer, result stagingSyncDTO) error {
	var b strings.Builder
	for _, repo := range result.Repos {
		if repo.Path != "" {
			fmt.Fprintf(&b, "%s:\n", repo.Path)
		}
		for _, m := range repo.Merged {
			fmt.Fprintf(&b, "%s: %s\n", m.Result, m.Source)
		}
		fmt.Fprintf(&b, "%s is at %s\n", result.Branch, shortSHA(repo.Head))
	}
	for _, warning := range result.Warnings {
		fmt.Fprintf(&b, "warning: %s\n", warning)
	}
	fmt.Fprintf(&b, "worktree: %s\n", result.Workspace)
	_, err := io.WriteString(out, b.String())
	return err
}

func writeStagingStatus(out io.Writer, status stagingStatusDTO) error {
	var b strings.Builder
	fmt.Fprintf(&b, "orchestrator: %s\nworktree: %s\n", status.OrchestratorSessionID, status.Workspace)
	for _, repo := range status.Repos {
		name := repo.Path
		if name == "" {
			name = "."
		}
		switch {
		case repo.Head == "":
			fmt.Fprintf(&b, "%s: not synced yet; run `ao staging sync`\n", name)
		case repo.CurrentBranch != status.Branch:
			fmt.Fprintf(&b, "%s: worktree is on %q, not %s; run `ao staging sync`\n", name, repo.CurrentBranch, status.Branch)
		default:
			fmt.Fprintf(&b, "%s: %s at %s\n", name, status.Branch, shortSHA(repo.Head))
		}
		for _, include := range repo.Includes {
			fmt.Fprintf(&b, "  includes %s\n", include)
		}
	}
	fmt.Fprintf(&b, "server: %s", status.Server.State)
	if status.Server.Configuration != "" {
		fmt.Fprintf(&b, " %s", status.Server.Configuration)
	}
	if status.Server.URL != "" && status.Server.State != "stopped" {
		fmt.Fprintf(&b, " %s", status.Server.URL)
	}
	b.WriteByte('\n')
	if status.Server.Error != "" {
		fmt.Fprintf(&b, "Error: %s\n", status.Server.Error)
	}
	_, err := io.WriteString(out, b.String())
	return err
}

func shortSHA(sha string) string {
	if len(sha) > 9 {
		return sha[:9]
	}
	return sha
}
