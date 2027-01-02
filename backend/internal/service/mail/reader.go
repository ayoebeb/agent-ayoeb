package mail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Errors a read can end in.
var (
	// ErrNeedsSignIn means Google no longer accepts the sign-in.
	ErrNeedsSignIn = errors.New("mail sign-in is no longer accepted")
	// ErrBadClient means Google does not know the owner's project client.
	ErrBadClient = errors.New("google does not know this client")
	// ErrHistoryExpired means the change list is too old to continue from.
	ErrHistoryExpired = errors.New("mail history expired")
	// ErrAPIDisabled means the Gmail API is switched off in the owner's Google project.
	ErrAPIDisabled = errors.New("the gmail api is off in the owner's google project")
	// errUnauthorized is a 401 before it is decided whether a fresh token helps.
	errUnauthorized = errors.New("google did not accept the access token")
	// ErrTransient is a failure that may pass: no connection, a busy server.
	ErrTransient = errors.New("mail service not reachable right now")
)

// Profile says whose mailbox it is and where its change list stands.
type Profile struct {
	Email     string
	HistoryID string
}

// MessageRef is a mail as the change list names it.
type MessageRef struct {
	ID       string
	ThreadID string
	Labels   []string
}

// HistoryPage is one page of changes.
type HistoryPage struct {
	Added     []MessageRef
	HistoryID string
	NextPage  string
}

// Message is the header data of one mail. Nothing of its body is ever read.
type Message struct {
	MessageRef
	From       string
	Subject    string
	ReceivedAt time.Time
	// Snippet is the first lines Gmail itself puts in its metadata answer. It is the
	// only text of the mail that is ever seen, and only used when the owner turned on
	// "let your assistant understand your mail".
	Snippet string
	// Bulk is set for mail that is not from a person: Auto-Submitted (an out-of-office
	// or other automatic message) or Precedence bulk, list or junk. List-Unsubscribe
	// does not count: suppliers and webshops put it on real answers.
	Bulk bool
}

// Reader reads one mailbox. It has no method that changes anything, and the HTTP
// client under it cannot send one (see guard).
type Reader struct {
	hc    *http.Client
	base  string
	token func(context.Context) (string, error)
	// forget drops the cached access token, so the next call fetches a fresh one.
	forget func()
}

// get reads one answer. A 401 usually means the cached access token ran out early,
// so it is asked once more with a fresh one before the sign-in is called dead.
func (r *Reader) get(ctx context.Context, path string, q url.Values, out any) error {
	err := r.getOnce(ctx, path, q, out)
	if errors.Is(err, errUnauthorized) && r.forget != nil {
		r.forget()
		err = r.getOnce(ctx, path, q, out)
	}
	if errors.Is(err, errUnauthorized) {
		return ErrNeedsSignIn
	}
	return err
}

func (r *Reader) getOnce(ctx context.Context, path string, q url.Values, out any) error {
	token, err := r.token(ctx)
	if err != nil {
		return err
	}
	u := r.base + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, http.NoBody)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := r.hc.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrTransient, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	switch {
	case resp.StatusCode == http.StatusOK:
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("%w: unreadable answer", ErrTransient)
		}
		return nil
	case resp.StatusCode == http.StatusNotFound && strings.HasPrefix(path, "/history"):
		return ErrHistoryExpired
	case resp.StatusCode == http.StatusUnauthorized:
		return errUnauthorized
	case resp.StatusCode == http.StatusForbidden && apiDisabled(body):
		return ErrAPIDisabled
	case resp.StatusCode == http.StatusForbidden && !rateLimited(body):
		return ErrNeedsSignIn
	default:
		return fmt.Errorf("%w: status %d", ErrTransient, resp.StatusCode)
	}
}

// apiDisabled tells "the Gmail API is not switched on in this project" from a refused sign-in.
func apiDisabled(body []byte) bool {
	s := string(body)
	return strings.Contains(s, "accessNotConfigured") || strings.Contains(s, "SERVICE_DISABLED") || strings.Contains(s, "has not been used in project")
}

// rateLimited tells a quota answer (try later) from a refusal (sign in again).
func rateLimited(body []byte) bool {
	s := string(body)
	return strings.Contains(s, "rateLimitExceeded") || strings.Contains(s, "userRateLimitExceeded") || strings.Contains(s, "quotaExceeded")
}

// Profile reads whose mailbox this is.
func (r *Reader) Profile(ctx context.Context) (Profile, error) {
	var p struct {
		Email     string `json:"emailAddress"`
		HistoryID string `json:"historyId"`
	}
	if err := r.get(ctx, "/profile", nil, &p); err != nil {
		return Profile{}, err
	}
	return Profile{Email: p.Email, HistoryID: p.HistoryID}, nil
}

// History reads the mails added after a point in the change list.
func (r *Reader) History(ctx context.Context, start, page string) (HistoryPage, error) {
	q := url.Values{"startHistoryId": {start}, "historyTypes": {"messageAdded"}, "maxResults": {"100"}}
	if page != "" {
		q.Set("pageToken", page)
	}
	var resp struct {
		History []struct {
			MessagesAdded []struct {
				Message struct {
					ID       string   `json:"id"`
					ThreadID string   `json:"threadId"`
					Labels   []string `json:"labelIds"`
				} `json:"message"`
			} `json:"messagesAdded"`
		} `json:"history"`
		HistoryID string `json:"historyId"`
		NextPage  string `json:"nextPageToken"`
	}
	if err := r.get(ctx, "/history", q, &resp); err != nil {
		return HistoryPage{}, err
	}
	out := HistoryPage{HistoryID: resp.HistoryID, NextPage: resp.NextPage}
	for _, h := range resp.History {
		for _, a := range h.MessagesAdded {
			out.Added = append(out.Added, MessageRef{ID: a.Message.ID, ThreadID: a.Message.ThreadID, Labels: a.Message.Labels})
		}
	}
	return out, nil
}

// Find lists mails by a Gmail search and/or labels, newest first, at most max.
func (r *Reader) Find(ctx context.Context, query string, labels []string, limit int) ([]MessageRef, error) {
	q := url.Values{"maxResults": {strconv.Itoa(limit)}}
	if query != "" {
		q.Set("q", query)
	}
	for _, l := range labels {
		q.Add("labelIds", l)
	}
	var resp struct {
		Messages []struct {
			ID       string `json:"id"`
			ThreadID string `json:"threadId"`
		} `json:"messages"`
	}
	if err := r.get(ctx, "/messages", q, &resp); err != nil {
		return nil, err
	}
	out := make([]MessageRef, 0, len(resp.Messages))
	for _, m := range resp.Messages {
		out = append(out, MessageRef{ID: m.ID, ThreadID: m.ThreadID})
	}
	return out, nil
}

// Message reads the headers of one mail: who it is from, the subject, its labels.
func (r *Reader) Message(ctx context.Context, id string) (Message, error) {
	q := url.Values{"format": {"metadata"}}
	for _, h := range []string{"From", "Subject", "Precedence", "Auto-Submitted"} {
		q.Add("metadataHeaders", h)
	}
	var resp struct {
		ID           string   `json:"id"`
		ThreadID     string   `json:"threadId"`
		Labels       []string `json:"labelIds"`
		InternalDate string   `json:"internalDate"`
		Snippet      string   `json:"snippet"`
		Payload      struct {
			Headers []struct {
				Name  string `json:"name"`
				Value string `json:"value"`
			} `json:"headers"`
		} `json:"payload"`
	}
	if err := r.get(ctx, "/messages/"+url.PathEscape(id), q, &resp); err != nil {
		return Message{}, err
	}
	m := Message{MessageRef: MessageRef{ID: resp.ID, ThreadID: resp.ThreadID, Labels: resp.Labels}, Snippet: resp.Snippet}
	if ms, err := strconv.ParseInt(resp.InternalDate, 10, 64); err == nil {
		m.ReceivedAt = time.UnixMilli(ms)
	}
	for _, h := range resp.Payload.Headers {
		switch strings.ToLower(h.Name) {
		case "from":
			m.From = h.Value
		case "subject":
			m.Subject = h.Value
		case "precedence":
			if v := strings.ToLower(strings.TrimSpace(h.Value)); v == "bulk" || v == "list" || v == "junk" {
				m.Bulk = true
			}
		case "auto-submitted":
			if v := strings.ToLower(strings.TrimSpace(h.Value)); v != "" && v != "no" {
				m.Bulk = true
			}
		}
	}
	return m, nil
}
