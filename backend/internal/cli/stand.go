package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// The names of the two groups as the CLI prints them.
const (
	standWaitingOnUser = "Waiting on the user"
	standRunning       = "Running or waiting on others"
)

type standSetOptions struct {
	id       string
	group    string
	category string
	due      string
	title    string
	detail   string
	who      string
	link     string
	options  []string
	command  string
	confirm  bool
}

// The stand request and response types mirror the daemon's DTOs.
type standOption struct {
	Label       string `json:"label"`
	Recommended bool   `json:"recommended"`
}

type standSetRequest struct {
	Group    string        `json:"group"`
	Title    string        `json:"title"`
	Detail   string        `json:"detail,omitempty"`
	Who      string        `json:"who,omitempty"`
	Link     string        `json:"link,omitempty"`
	Options  []standOption `json:"options,omitempty"`
	Command  string        `json:"command,omitempty"`
	Confirm  bool          `json:"confirm,omitempty"`
	Category string        `json:"category,omitempty"`
	Due      string        `json:"due,omitempty"`
}

type standItem struct {
	ProjectID   string        `json:"projectId"`
	ProjectName string        `json:"projectName"`
	SessionID   string        `json:"sessionId"`
	ID          string        `json:"id"`
	Group       string        `json:"group"`
	Title       string        `json:"title"`
	Detail      string        `json:"detail"`
	Who         string        `json:"who"`
	Link        string        `json:"link"`
	Options     []standOption `json:"options"`
	Command     string        `json:"command"`
	Confirm     bool          `json:"confirm"`
	Answer      string        `json:"answer"`
	AnsweredAt  *time.Time    `json:"answeredAt,omitempty"`
	UpdatedAt   time.Time     `json:"updatedAt"`
	Unconfirmed bool          `json:"unconfirmed"`
	Category    string        `json:"category,omitempty"`
	Due         string        `json:"due,omitempty"`
}

type standPR struct {
	Number int    `json:"number"`
	URL    string `json:"url"`
	Draft  bool   `json:"draft"`
	CI     string `json:"ci"`
	Review string `json:"review"`
}

type standAutoItem struct {
	Kind        string     `json:"kind"`
	Group       string     `json:"group"`
	ProjectID   string     `json:"projectId"`
	ProjectName string     `json:"projectName"`
	SessionID   string     `json:"sessionId"`
	Title       string     `json:"title"`
	Detail      string     `json:"detail"`
	Status      string     `json:"status"`
	Review      string     `json:"review"`
	PR          *standPR   `json:"pr,omitempty"`
	ResumesAt   *time.Time `json:"resumesAt,omitempty"`
}

type standResponse struct {
	Items []standItem     `json:"items"`
	Auto  []standAutoItem `json:"auto"`
}

type standSetResponse struct {
	Outcome string    `json:"outcome"`
	Item    standItem `json:"item"`
}

type standRemoveResponse struct {
	Removed bool `json:"removed"`
}

func newStandCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "stand",
		Short: "Show the user what waits on them and what is running",
		Long: `The Stand is the screen beside your chat and on the app's Home page. It shows
what waits on the user ("you") and what runs or waits on someone else ("others").
Keep it current with "ao stand set" and "ao stand rm" instead of writing status
tables in your replies.

Live workers, running and paused reviews, pull request checks and reviews,
usage-limit pauses and Autopilot parked items appear on their own: never add
them yourself.`,
	}
	cmd.AddCommand(newStandSetCommand(ctx), newStandRemoveCommand(ctx), newStandListCommand(ctx))
	return cmd
}

func newStandSetCommand(ctx *commandContext) *cobra.Command {
	var opts standSetOptions
	cmd := &cobra.Command{
		Use:   "set",
		Short: "Add or update one item",
		Long: `Add an item to the Stand, or update the item with the same id. Only a project
orchestrator can; the session is taken from AO_SESSION_ID.

The user answers an item of group "you" with an option button, "Gedaan" (done) or
their own words. The answer reaches you as a message:
  Antwoord op '<title>': <answer>
Then update or remove the item. A button never performs anything itself.

Give every item of group "you" a --category; it is the section the user finds it in:
  decide  a choice only the user can make (the only category that counts in the badge)
  test    something the user tries and reports on
  do      something the user does themselves: restart, sign in, run a command
  later   nothing now; add --due YYYY-MM-DD when it has a date
  info    good to know, no action needed
Keep titles short (about 60 characters) and put the rest in --detail. To change an
item, set it again with the same --id; find the id with "ao stand ls".

  ao stand set --id merge-export --group you --category decide --title "Merge the invoice export?" \
    --detail "CI is green and the review approved it." \
    --option "Merge now|recommended" --option "Wait" --confirm \
    --link https://github.com/acme/shop/pull/42
  ao stand set --id token --group you --category do --title "Sign in to GitHub on this PC" --command "gh auth login"
  ao stand set --id plan --group you --category later --due 2027-03-15 --title "Cancel the old plan"
  ao stand set --id build --group others --title "Release build" --who CI --detail "Waiting for macOS"`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.standSet(cmd.Context(), opts)
		},
	}
	flags := cmd.Flags()
	flags.StringVar(&opts.id, "id", "", "Short slug of the item, such as merge-export (required)")
	flags.StringVar(&opts.group, "group", "", `Who it waits on: "you" (the user) or "others" (required)`)
	flags.StringVar(&opts.category, "category", "", "Section of an item of group you: decide, test, do, later or info")
	flags.StringVar(&opts.due, "due", "", "Day a later item comes back, as YYYY-MM-DD (group you)")
	flags.StringVar(&opts.title, "title", "", "What it is, in plain words (required)")
	flags.StringVar(&opts.detail, "detail", "", "Short explanation: what the user does next, then why")
	flags.StringVar(&opts.who, "who", "", "Who is working on it or waited on")
	flags.StringVar(&opts.link, "link", "", "http, https or ao:// link")
	flags.StringArrayVar(&opts.options, "option", nil, `Answer button, "label" or "label|recommended" (repeatable, group you)`)
	flags.StringVar(&opts.command, "command", "", "Command the user can copy; AO never runs it")
	flags.BoolVar(&opts.confirm, "confirm", false, "Ask the user to confirm before a button sends the answer")
	return cmd
}

func newStandRemoveCommand(ctx *commandContext) *cobra.Command {
	var id string
	cmd := &cobra.Command{
		Use:   "rm",
		Short: "Remove one item",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.standRemove(cmd.Context(), id)
		},
	}
	cmd.Flags().StringVar(&id, "id", "", "Slug of the item to remove (required)")
	return cmd
}

func newStandListCommand(ctx *commandContext) *cobra.Command {
	var all, asJSON bool
	cmd := &cobra.Command{
		Use:   "ls",
		Short: "List the items of this project",
		Long: `List the Stand of this session's project, including the automatic items. Without
AO_SESSION_ID, or with --all, every project is listed.`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.standList(cmd.Context(), all, asJSON)
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "List every project")
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print JSON")
	return cmd
}

func standSessionID() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", usageError{errors.New("usage: AO_SESSION_ID is required; run this from the orchestrator session")}
	}
	return sessionID, nil
}

func standItemPath(sessionID, id string) string {
	return "stand/sessions/" + url.PathEscape(sessionID) + "/items/" + url.PathEscape(id)
}

func parseStandOption(raw string) (standOption, error) {
	option := standOption{Label: raw}
	if i := strings.LastIndex(raw, "|"); i >= 0 {
		if !strings.EqualFold(strings.TrimSpace(raw[i+1:]), "recommended") {
			return option, usageError{fmt.Errorf(`usage: --option %q: only "|recommended" may follow the label`, raw)}
		}
		option = standOption{Label: raw[:i], Recommended: true}
	}
	option.Label = strings.TrimSpace(option.Label)
	if option.Label == "" {
		return option, usageError{errors.New("usage: --option needs a label")}
	}
	return option, nil
}

func (c *commandContext) standSet(ctx context.Context, opts standSetOptions) error {
	id := strings.TrimSpace(opts.id)
	group := strings.TrimSpace(opts.group)
	if id == "" || strings.TrimSpace(opts.title) == "" {
		return usageError{errors.New("usage: --id, --group and --title are required")}
	}
	if group != "you" && group != "others" {
		return usageError{errors.New(`usage: --group must be "you" or "others"`)}
	}
	category, due := strings.TrimSpace(opts.category), strings.TrimSpace(opts.due)
	switch category {
	case "", "decide", "test", "do", "later", "info":
	default:
		return usageError{errors.New("usage: --category must be decide, test, do, later or info")}
	}
	if group != "you" && (category != "" || due != "") {
		return usageError{errors.New(`usage: --category and --due belong to --group you`)}
	}
	if due != "" {
		if _, err := time.Parse(time.DateOnly, due); err != nil {
			return usageError{fmt.Errorf("usage: --due %q must be a date written as YYYY-MM-DD", due)}
		}
	}
	req := standSetRequest{
		Group: group, Title: opts.title, Detail: opts.detail, Who: opts.who, Link: opts.link,
		Command: opts.command, Confirm: opts.confirm, Category: category, Due: due,
	}
	for _, raw := range opts.options {
		option, err := parseStandOption(raw)
		if err != nil {
			return err
		}
		req.Options = append(req.Options, option)
	}
	sessionID, err := standSessionID()
	if err != nil {
		return err
	}
	var out standSetResponse
	if err := c.putJSON(ctx, standItemPath(sessionID, id), req, &out); err != nil {
		return err
	}
	where := standWaitingOnUser
	if group == "others" {
		where = standRunning
	}
	switch {
	case out.Outcome == "unchanged" && out.Item.Answer != "":
		_, _ = fmt.Fprintf(c.deps.Out, "Unchanged: the user already answered %q with %q. Update or remove the item.\n", id, out.Item.Answer)
	case out.Outcome == "unchanged":
		_, _ = fmt.Fprintf(c.deps.Out, "Unchanged: %q is already under %q.\n", id, where)
	case out.Outcome == "updated" && out.Item.Answer != "":
		_, _ = fmt.Fprintf(c.deps.Out, "Updated %q. The user already answered it with %q, and that answer stays.\n", id, out.Item.Answer)
	case out.Outcome == "updated":
		_, _ = fmt.Fprintf(c.deps.Out, "Updated %q under %q.\n", id, where)
	default:
		_, _ = fmt.Fprintf(c.deps.Out, "Added %q under %q.\n", id, where)
	}
	return nil
}

func (c *commandContext) standRemove(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return usageError{errors.New("usage: --id is required")}
	}
	sessionID, err := standSessionID()
	if err != nil {
		return err
	}
	var out standRemoveResponse
	if err := c.deleteJSON(ctx, standItemPath(sessionID, id), &out); err != nil {
		return err
	}
	if out.Removed {
		_, _ = fmt.Fprintf(c.deps.Out, "Removed %q.\n", id)
	} else {
		_, _ = fmt.Fprintf(c.deps.Out, "No item %q to remove.\n", id)
	}
	return nil
}

func (c *commandContext) standList(ctx context.Context, all, asJSON bool) error {
	path := "stand"
	if sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID")); sessionID != "" && !all {
		path += "?sessionId=" + url.QueryEscape(sessionID)
	}
	var out standResponse
	if err := c.getJSON(ctx, path, &out); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(c.deps.Out, out)
	}
	printStand(c.deps.Out, out)
	return nil
}

func printStand(w io.Writer, view standResponse) {
	for _, group := range []struct{ key, title string }{
		{"you", standWaitingOnUser},
		{"others", standRunning},
	} {
		_, _ = fmt.Fprintln(w, group.title)
		count := 0
		for _, item := range view.Items {
			if item.Group != group.key {
				continue
			}
			count++
			line := fmt.Sprintf("  %s  %s", item.ID, item.Title)
			if item.Category != "" {
				line += "  [" + item.Category + "]"
			}
			if item.Due != "" {
				line += "  due " + item.Due
			}
			if item.Who != "" {
				line += " (" + item.Who + ")"
			}
			if item.Answer != "" {
				line += fmt.Sprintf("  [answered: %s]", item.Answer)
				if item.Unconfirmed {
					line += " (delivery not confirmed)"
				}
			}
			if item.ProjectName != "" {
				line += "  · " + item.ProjectName
			}
			_, _ = fmt.Fprintln(w, line)
		}
		for _, item := range view.Auto {
			if item.Group != group.key {
				continue
			}
			count++
			_, _ = fmt.Fprintln(w, "  "+standAutoLine(item))
		}
		if count == 0 {
			_, _ = fmt.Fprintln(w, "  nothing")
		}
	}
}

// standAutoLine words one automatic item.
func standAutoLine(item standAutoItem) string {
	parts := []string{}
	switch item.Kind {
	case "usage_prompt":
		parts = append(parts, "usage limit "+item.Title+": switch account or wait")
	case "autopilot_parked":
		parts = append(parts, "parked by Autopilot: "+item.Title)
	case "autonomous":
		parts = append(parts, "Autonomous ("+item.Detail+"): "+item.Title)
	case "orchestrator_input":
		parts = append(parts, item.Title+": waits for your input")
	default:
		parts = append(parts, item.Title+": "+strings.ReplaceAll(item.Status, "_", " "))
	}
	if item.PR != nil {
		pr := fmt.Sprintf("PR #%d", item.PR.Number)
		if item.PR.CI != "" && item.PR.CI != "unknown" {
			pr += " CI " + item.PR.CI
		}
		if item.PR.Review != "" && item.PR.Review != "none" {
			pr += " review " + strings.ReplaceAll(item.PR.Review, "_", " ")
		}
		parts = append(parts, pr)
	}
	if item.Review != "" {
		parts = append(parts, "AO review "+item.Review)
	}
	if item.ResumesAt != nil {
		parts = append(parts, "resumes "+item.ResumesAt.Local().Format("15:04"))
	}
	line := "(auto) " + strings.Join(parts, " · ")
	if item.SessionID != "" {
		line += "  [" + item.SessionID + "]"
	}
	if item.ProjectName != "" {
		line += "  · " + item.ProjectName
	}
	return line
}
