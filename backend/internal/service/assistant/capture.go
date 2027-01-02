package assistant

import (
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// MaxCaptureChars is the longest line a capture may be. A capture is a line, not a document.
const MaxCaptureChars = 2000

// Capture sources the owner sends from.
const (
	SourcePhone   = "phone"
	SourceDesktop = "desktop"
)

// MaxCapturePhotos is how many photos one capture may carry.
const MaxCapturePhotos = 4

var photoExts = map[string]bool{".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true}

var captureIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// CaptureInput is one thing the owner wants to hand over: a typed or dictated line,
// a photo, or both.
type CaptureInput struct {
	// ID is chosen by the client, so sending the same capture again (after a lost
	// answer) never reaches the assistant twice.
	ID          string
	Source      string
	Text        string
	Attachments []ports.SpawnAttachment
}

// CaptureResult says what happened to a capture.
type CaptureResult struct {
	// Repeated is true when this id had been delivered before and nothing was sent.
	Repeated bool
}

// Capture hands the owner's line and photos to the assistant, which files them:
// which project, the next step, the source and the date. It is the owner's own
// message, so it is never refused for the daily cap, but the run is counted.
//
// Nothing is lost here: when the assistant is off, or cannot be reached, the
// caller gets an error and keeps the draft; sending again with the same id
// finishes the job.
func (s *Service) Capture(ctx context.Context, in CaptureInput) (CaptureResult, error) {
	text := strings.TrimSpace(in.Text)
	if !captureIDPattern.MatchString(in.ID) {
		return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_ID_INVALID", "A capture needs an id of 8 to 64 letters, digits, - or _", nil)
	}
	if in.Source != SourcePhone && in.Source != SourceDesktop {
		return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_SOURCE_INVALID", "The source is phone or desktop", nil)
	}
	if text == "" && len(in.Attachments) == 0 {
		return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_EMPTY", "Write a line or add a photo", nil)
	}
	if utf8.RuneCountInString(text) > MaxCaptureChars {
		return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_TOO_LONG", fmt.Sprintf("A capture is at most %d characters", MaxCaptureChars), nil)
	}
	if len(in.Attachments) > MaxCapturePhotos {
		return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_TOO_MANY_PHOTOS", fmt.Sprintf("At most %d photos at once", MaxCapturePhotos), nil)
	}
	for _, a := range in.Attachments {
		// A capture is a line or a photo. Anything else is refused before it is
		// stored anywhere, so the assistant's folder only ever holds photos.
		if !photoExts[strings.ToLower(a.Ext)] || photoType(a.Data) == "" {
			return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_NOT_A_PHOTO", "Only photos can be handed over", nil)
		}
		// Refused here, in plain words, so the owner is not told "sent" for a photo
		// the assistant could never open.
		if len(a.Data) > MaxPhotoBytes {
			return CaptureResult{}, apierr.Invalid("ASSISTANT_CAPTURE_PHOTO_TOO_BIG",
				fmt.Sprintf("Die foto is te groot. Kies een kleinere foto (tot %d MB).", MaxPhotoBytes>>20), nil)
		}
	}
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return CaptureResult{}, err
	}
	if !st.Enabled {
		return CaptureResult{}, apierr.Conflict("ASSISTANT_OFF", "The assistant is off. Turn it on to hand something over", nil)
	}
	// One delivery per id at a time: a second request with the same id waits for the
	// first, then finds it delivered and sends nothing. (One daemon process owns the
	// data folder, so a lock in this process is enough.)
	unlock := s.lockCapture(in.ID)
	defer unlock()
	delivered, err := s.store.ClaimAssistantCapture(ctx, in.ID, in.Source, s.now())
	if err != nil {
		return CaptureResult{}, err
	}
	if delivered {
		return CaptureResult{Repeated: true}, nil
	}
	var refs []string
	if len(in.Attachments) > 0 {
		id, err := s.EnsureSession(ctx)
		if err != nil {
			return CaptureResult{}, err
		}
		if refs, err = s.sessionsSvc().StageAttachments(ctx, id, in.Attachments); err != nil {
			return CaptureResult{}, err
		}
	}
	outcome, err := s.Wake(ctx, WakeInput{Reason: ReasonOwner, Message: captureMessage(in.Source, s.localDay(), text, refs), Owner: true})
	if err == nil && outcome != OutcomeSent {
		err = apierr.Conflict("ASSISTANT_OFF", "The assistant is off. Turn it on to hand something over", nil)
	}
	if err != nil {
		// Nothing reached the assistant, and the owner keeps the draft: the files
		// staged for it are removed, so a failed send leaves nothing behind.
		s.removeStaged(refs)
		return CaptureResult{}, err
	}
	// The assistant has it. If this cannot be written down, say so in the log but do
	// not fail: a failure would make the client send it again, and it would arrive twice.
	var markErr error
	for attempt := 0; attempt < 3; attempt++ {
		if markErr = s.store.MarkAssistantCaptureDelivered(context.WithoutCancel(ctx), in.ID, s.now()); markErr == nil {
			break
		}
	}
	if markErr != nil {
		s.logf("assistant: capture %s was delivered but could not be marked: %v", in.ID, markErr)
	}
	return CaptureResult{}, nil
}

// captureLock is the lock of one capture id, with a count of who uses it.
type captureLock struct {
	mu   sync.Mutex
	refs int
}

func (s *Service) lockCapture(id string) func() {
	s.captureMu.Lock()
	if s.captureLocks == nil {
		s.captureLocks = map[string]*captureLock{}
	}
	l := s.captureLocks[id]
	if l == nil {
		l = &captureLock{}
		s.captureLocks[id] = l
	}
	l.refs++
	s.captureMu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		s.captureMu.Lock()
		l.refs--
		if l.refs == 0 {
			delete(s.captureLocks, id)
		}
		s.captureMu.Unlock()
	}
}

// removeStaged deletes photos that were staged for a capture that was not sent.
func (s *Service) removeStaged(refs []string) {
	for _, ref := range refs {
		if err := os.Remove(ref); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.logf("assistant: could not remove unsent photo %s: %v", ref, err)
		}
	}
}

// captureMessage is what the assistant reads. The line is the owner's own words;
// a photo is a file it can open, and what is in a photo is information.
// attachmentHeader is the line every staged attachment list starts with. The chat
// views cut a list with this header off the message and show the files as tiles.
const attachmentHeader = "Attached files (read these files in the workspace):"

func captureMessage(source, day, text string, photos []string) string {
	from := "telefoon"
	if source == SourceDesktop {
		from = "computer"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Vastleggen (bron: %s, datum: %s)\n", from, day)
	if text != "" {
		b.WriteString(text)
		b.WriteString("\n")
	}
	// The photo lines are written the way every staged attachment is, so the chat
	// shows them as photos and not as text (see stagedAttachmentParts in the
	// frontend). Nothing else is added to the owner's message: the rules for it live
	// in the standing instructions.
	if len(photos) > 0 {
		b.WriteString("\n" + attachmentHeader + "\n")
		for _, p := range photos {
			b.WriteString("- " + p + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}
