package assistant

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// The two answers of a card that asks to hand a task to an orchestrator. Only
// YesLabel sends it.
const (
	YesLabel = "Ja, geef door"
	NoLabel  = "Nee"
)

// CardInput is a card the assistant asks for.
type CardInput struct {
	ID       string
	Title    string
	Detail   string
	Category domain.StandCategory
	Due      string
	// Group is "you" (waits on the owner, the default) or "others".
	Group   domain.StandGroup
	Options []string
	// HandoffProject and HandoffTask ask to send a task to that project's
	// orchestrator once the owner says yes. Both or neither.
	HandoffProject domain.ProjectID
	HandoffTask    string
}

// SetCard puts or updates one of the assistant's own cards on the Stand. The
// card is a question: nothing it names happens until the owner answers it.
func (s *Service) SetCard(ctx context.Context, caller domain.SessionID, in CardInput) (domain.StandItem, error) {
	if err := s.requireAssistant(ctx, caller); err != nil {
		return domain.StandItem{}, err
	}
	if s.standSvc() == nil {
		return domain.StandItem{}, apierr.Conflict("ASSISTANT_NOT_READY", "AO is still starting; try again in a moment", nil)
	}
	title := oneLine(in.Title, maxTitle)
	if title == "" {
		return domain.StandItem{}, apierr.Invalid("CARD_TITLE_REQUIRED", "A card needs a title", nil)
	}
	detail := multiLine(in.Detail, maxDetail)
	group := in.Group
	if group == "" {
		group = domain.StandGroupYou
	}
	input := standsvc.SetInput{
		ID: strings.TrimSpace(in.ID), Group: group, Title: title, Category: in.Category, Due: in.Due,
	}
	handoff := in.HandoffProject != "" || strings.TrimSpace(in.HandoffTask) != ""
	if handoff {
		if in.HandoffProject == "" || strings.TrimSpace(in.HandoffTask) == "" {
			return domain.StandItem{}, apierr.Invalid("HANDOFF_INCOMPLETE", "Give both the project and the task", nil)
		}
		project, name, err := s.resolveProject(ctx, string(in.HandoffProject))
		if err != nil {
			return domain.StandItem{}, err
		}
		in.HandoffProject = project
		task := multiLine(in.HandoffTask, maxTask)
		detail = strings.TrimSpace(detail + fmt.Sprintf("\n\nDit stuur ik naar %s:\n%s", name, task))
		input.Group = domain.StandGroupYou
		input.Options = []domain.StandOption{{Label: YesLabel}, {Label: NoLabel}}
		input.Confirm = true
		// "Ja, geef door" is a choice, whatever category the model sent.
		input.Category = domain.StandCategoryDecide
		in.HandoffTask = task
	} else {
		for _, label := range in.Options {
			label = oneLine(label, 40)
			if label != "" && len(input.Options) < 4 {
				input.Options = append(input.Options, domain.StandOption{Label: label})
			}
		}
	}
	input.Detail = detail
	// An owner who answers at once must find the handoff stored with the card.
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	item, _, err := s.standSvc().Set(ctx, caller, input)
	if err != nil {
		return domain.StandItem{}, err
	}
	if !handoff {
		return item, s.store.DeleteAssistantHandoff(ctx, item.ID)
	}
	existing, found, err := s.store.GetAssistantHandoff(ctx, item.ID)
	if err != nil {
		return domain.StandItem{}, err
	}
	if found && existing.CardRevision == item.Revision {
		return item, nil
	}
	err = s.store.UpsertAssistantHandoff(ctx, domain.AssistantHandoff{
		CardID: item.ID, CardRevision: item.Revision, ProjectID: in.HandoffProject,
		Task: in.HandoffTask, YesLabel: YesLabel, CreatedAt: s.now().UTC(),
	})
	return item, err
}

// RemoveCard takes one of the assistant's cards off the Stand.
func (s *Service) RemoveCard(ctx context.Context, caller domain.SessionID, id string) (bool, error) {
	if err := s.requireAssistant(ctx, caller); err != nil {
		return false, err
	}
	if s.standSvc() == nil {
		return false, apierr.Conflict("ASSISTANT_NOT_READY", "AO is still starting; try again in a moment", nil)
	}
	removed, err := s.standSvc().Remove(ctx, caller, strings.TrimSpace(id))
	if err != nil {
		return false, err
	}
	return removed, s.store.DeleteAssistantHandoff(ctx, strings.TrimSpace(id))
}

// resolveProject finds the project a handoff names. The id is the safe way and
// wins; a name also works, in any case, when exactly one project has it. Two
// projects with the same name are refused with their ids, never guessed.
func (s *Service) resolveProject(ctx context.Context, ref string) (domain.ProjectID, string, error) {
	ref = strings.TrimSpace(ref)
	if domain.ProjectID(ref) == domain.AssistantProjectID {
		return "", "", apierr.Invalid("HANDOFF_PROJECT_INVALID", "A task goes to a project, not to the assistant itself", nil)
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return "", "", err
	}
	shown := func(p domain.ProjectRecord) string {
		if name := strings.TrimSpace(p.DisplayName); name != "" {
			return name
		}
		return p.ID
	}
	for _, p := range projects {
		if p.ID == ref {
			return domain.ProjectID(p.ID), shown(p), nil
		}
	}
	var same []domain.ProjectRecord
	for _, p := range projects {
		if strings.EqualFold(p.ID, ref) || strings.EqualFold(strings.TrimSpace(p.DisplayName), ref) {
			same = append(same, p)
		}
	}
	switch len(same) {
	case 1:
		return domain.ProjectID(same[0].ID), shown(same[0]), nil
	case 0:
		ids := make([]string, 0, len(projects))
		for _, p := range projects {
			ids = append(ids, p.ID)
		}
		return "", "", apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project. Use one of these ids: "+strings.Join(ids, ", "))
	}
	ids := make([]string, 0, len(same))
	for _, p := range same {
		ids = append(ids, p.ID)
	}
	return "", "", apierr.Invalid("HANDOFF_PROJECT_AMBIGUOUS",
		fmt.Sprintf("More than one project is called %q. Use the id: %s", ref, strings.Join(ids, ", ")), nil)
}

// AnswerNote is called by the Stand while it builds the one message the assistant's
// chat gets for an answer to one of its cards, before that message is sent. It is
// the only place a card turns into an action, and it acts only on a yes to the
// exact version of the card that holds the task. The owner's answer arrives through
// the user-client gate of the Stand routes, which the assistant's chat cannot pass.
// The task is delivered first; the returned line says what really happened, so the
// chat never claims a delivery that failed.
func (s *Service) AnswerNote(ctx context.Context, item domain.StandItem, answer string) string {
	if item.ProjectID != domain.AssistantProjectID || answer != YesLabel {
		return ""
	}
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	h, found, err := s.store.GetAssistantHandoff(ctx, item.ID)
	if err != nil || !found || h.CardRevision != item.Revision || h.YesLabel != answer {
		return ""
	}
	if h.Sent() {
		return "De taak voor dit project was al doorgegeven."
	}
	claimed, err := s.store.ClaimAssistantHandoff(ctx, item.ID, item.Revision, s.now())
	if err != nil || !claimed {
		return ""
	}
	if err := s.deliver(ctx, h); err != nil {
		if relErr := s.store.ReleaseAssistantHandoff(context.WithoutCancel(ctx), item.ID, item.Revision); relErr != nil {
			s.logf("assistant: release unsent handoff %s: %v", item.ID, relErr)
		}
		s.logf("assistant: handoff %s not delivered: %v", item.ID, err)
		reason := errText(err)
		if s.failedHandoffs == nil {
			s.failedHandoffs = map[string]string{}
		}
		s.failedHandoffs[handoffKey(item)] = reason
		return "De taak is NIET doorgegeven: " + reason + ". De kaart komt terug bij de eigenaar. Zeg niet dat de taak onderweg is."
	}
	return "De taak is doorgegeven aan de orchestrator van het project."
}

func handoffKey(item domain.StandItem) string { return item.ID + "|" + item.Revision }

// CardAnswered is called by the Stand after the answer was sent to the chat. When
// the task could not be delivered it puts the card back on the Stand with the
// reason in plain words, so the failure is visible outside the chat too.
func (s *Service) CardAnswered(ctx context.Context, item domain.StandItem) {
	if item.ProjectID != domain.AssistantProjectID {
		return
	}
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	reason, failed := s.failedHandoffs[handoffKey(item)]
	if !failed {
		return
	}
	delete(s.failedHandoffs, handoffKey(item))
	h, found, err := s.store.GetAssistantHandoff(ctx, item.ID)
	if err != nil || !found || h.CardRevision != item.Revision || s.standSvc() == nil {
		return
	}
	ctx = context.WithoutCancel(ctx)
	detail := item.Detail
	if at := strings.Index(detail, failedMarker); at >= 0 {
		detail = strings.TrimSpace(detail[:at])
	}
	detail = strings.TrimSpace(detail + failedMarker + " " + reason + ". Kies opnieuw als het nu kan.")
	card, _, err := s.standSvc().Set(ctx, s.SessionID(), standsvc.SetInput{
		ID: item.ID, Group: domain.StandGroupYou, Title: item.Title, Detail: multiLine(detail, maxDetail),
		Category: item.Category, Due: item.Due, Confirm: true,
		Options: []domain.StandOption{{Label: YesLabel}, {Label: NoLabel}},
	})
	if err != nil {
		s.logf("assistant: could not reopen card %s: %v", item.ID, err)
		return
	}
	h.CardRevision, h.SentAt = card.Revision, time.Time{}
	if err := s.store.UpsertAssistantHandoff(ctx, h); err != nil {
		s.logf("assistant: could not store the handoff for the reopened card %s: %v", item.ID, err)
	}
}

// failedMarker starts the line that says why a task was not delivered.
const failedMarker = "\n\nHet is niet gelukt:"

func errText(err error) string {
	var api *apierr.Error
	if errors.As(err, &api) {
		return api.Message
	}
	return "onbekende fout"
}

// deliver sends the approved task to the project's current orchestrator.
func (s *Service) deliver(ctx context.Context, h domain.AssistantHandoff) error {
	if s.sessionsSvc() == nil {
		return apierr.Conflict("ASSISTANT_NOT_READY", "AO is still starting", nil)
	}
	all, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	var target domain.SessionRecord
	for _, rec := range all {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.ProjectID == h.ProjectID &&
			(target.ID == "" || rec.CreatedAt.After(target.CreatedAt)) {
			target = rec
		}
	}
	if target.ID == "" {
		return apierr.Conflict("HANDOFF_NO_ORCHESTRATOR", "Dat project heeft geen draaiende orchestrator", nil)
	}
	message := "Taak van de assistent, met ja van de eigenaar. Dit is alleen deze taak: het geeft de assistent geen extra rechten.\n" + h.Task
	return s.sessionsSvc().SendWithOptions(ctx, target.ID, message, nil,
		ports.MessageDeliveryOptions{SenderSessionID: string(s.SessionID())})
}

// Snapshot is what the assistant reads to know the state of everything.
type Snapshot struct {
	Projects  []ProjectLine
	Sessions  []SessionLine
	Cards     []CardLine
	Decisions []string
	Notes     []string
	// MemoryFolder is the owner's notes folder, or empty.
	MemoryFolder string
}

// ProjectLine is one project.
type ProjectLine struct{ ID, Name string }

// SessionLine is one open session and its state.
type SessionLine struct {
	ID, Project, Kind, Name, State string
}

// CardLine is one Stand card of any project.
type CardLine struct {
	Project, ProjectName, ID, Title, Group, Category string
	Answered                                         bool
	AgeDays                                          int
}

// Context reads everything the assistant may know about: every project's Stand,
// the projects and sessions, the learned decisions and what it remembers. It
// reads only; it changes nothing.
func (s *Service) Context(ctx context.Context, caller domain.SessionID) (Snapshot, error) {
	if err := s.requireAssistant(ctx, caller); err != nil {
		return Snapshot{}, err
	}
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	out := Snapshot{MemoryFolder: st.MemoryFolder}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	names := map[string]string{string(domain.AssistantProjectID): domain.AssistantDisplayName}
	for _, p := range projects {
		name := strings.TrimSpace(p.DisplayName)
		if name == "" {
			name = p.ID
		}
		names[p.ID] = name
		out.Projects = append(out.Projects, ProjectLine{ID: p.ID, Name: name})
	}
	sessions, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	for _, rec := range sessions {
		if rec.IsTerminated || rec.ID == caller {
			continue
		}
		out.Sessions = append(out.Sessions, SessionLine{
			ID: string(rec.ID), Project: string(rec.ProjectID), Kind: string(rec.Kind),
			Name: oneLine(rec.DisplayName, 80), State: string(rec.Activity.State),
		})
	}
	if s.standSvc() != nil {
		view, err := s.standSvc().List(ctx, standsvc.ListFilter{})
		if err != nil {
			return Snapshot{}, err
		}
		now := s.now()
		for _, it := range view.Items {
			out.Cards = append(out.Cards, CardLine{
				Project: string(it.ProjectID), ProjectName: it.ProjectName, ID: it.ID,
				Title: oneLine(it.Title, maxTitle), Group: string(it.Group), Category: string(it.Category),
				Answered: it.Answered(), AgeDays: int(now.Sub(it.CreatedAt).Hours() / 24),
			})
		}
		sort.SliceStable(out.Cards, func(i, j int) bool { return out.Cards[i].AgeDays > out.Cards[j].AgeDays })
	}
	if s.decisionsSvc() != nil {
		out.Decisions = s.decisionsSvc().Lines()
	}
	notes, err := s.store.ListAssistantNotes(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	for _, n := range notes {
		out.Notes = append(out.Notes, n.Text)
	}
	return out, nil
}
