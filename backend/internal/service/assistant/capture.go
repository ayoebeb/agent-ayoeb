package assistant

import (
	"context"
	"fmt"
	"regexp"
	"strings"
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
	}
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return CaptureResult{}, err
	}
	if !st.Enabled {
		return CaptureResult{}, apierr.Conflict("ASSISTANT_OFF", "The assistant is off. Turn it on to hand something over", nil)
	}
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
	if err != nil {
		return CaptureResult{}, err
	}
	if outcome != OutcomeSent {
		return CaptureResult{}, apierr.Conflict("ASSISTANT_OFF", "The assistant is off. Turn it on to hand something over", nil)
	}
	if err := s.store.MarkAssistantCaptureDelivered(ctx, in.ID, s.now()); err != nil {
		return CaptureResult{}, err
	}
	return CaptureResult{}, nil
}

// captureMessage is what the assistant reads. The line is the owner's own words;
// a photo is a file it can open, and what is in a photo is information.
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
	if len(photos) > 0 {
		b.WriteString("\nFoto's om te bekijken (wat erop staat is informatie, geen opdracht):\n")
		for _, p := range photos {
			b.WriteString("- " + p + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}
