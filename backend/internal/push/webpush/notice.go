package webpush

import (
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"unicode"
)

// Notice is what the owner reads on the lock screen. It is general on purpose:
// a later source (a reminder, a mail reply) fills the same three fields and
// picks its own Open target. Only short plain text goes in: a title and one
// line. Nothing here may carry paths, mail content or secrets; callers pass a
// project name and a card title and nothing else.
type Notice struct {
	Title string
	Body  string
	// Open is where a tap goes inside the phone app: a query string such as
	// "?kaart=project%2Fitem", or empty for the app's first screen.
	Open string
	// Tag makes a newer notice replace an older one with the same tag.
	Tag string
	// Badge is the number on the app icon; nil leaves it alone.
	Badge *int
}

const (
	maxTitleRunes = 80
	maxBodyRunes  = 140
)

// oneLine makes device- or agent-provided text safe for a lock screen: one
// line, no control or format characters, at most limit characters.
func oneLine(text string, limit int) string {
	text = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, text)), " ")
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit-1]) + "…"
	}
	return text
}

// Payload is the JSON a phone receives. It follows the declarative Web Push
// format (WebKit, iOS 18.4 and later show it without running the service
// worker, and a push that fails to show cannot cost the subscription), and an
// older browser reads the same JSON in the service worker's push handler.
func (n Notice) Payload(appURL string) []byte {
	notification := map[string]any{
		"title":    oneLine(n.Title, maxTitleRunes),
		"body":     oneLine(n.Body, maxBodyRunes),
		"navigate": navigateURL(appURL, n.Open),
		"silent":   false,
	}
	if n.Tag != "" {
		notification["tag"] = oneLine(n.Tag, 64)
	}
	if n.Badge != nil {
		// The declarative format wants the count as text.
		notification["app_badge"] = strconv.Itoa(max(*n.Badge, 0))
	}
	out, err := json.Marshal(map[string]any{"web_push": 8030, "notification": notification})
	if err != nil {
		return []byte(`{"web_push":8030,"notification":{"title":"Ayo","navigate":""}}`)
	}
	return out
}

// navigateURL joins the app address and the notice's target. Only a query
// string is accepted, so a notice can never point outside the phone app.
func navigateURL(appURL, open string) string {
	if open == "" || !strings.HasPrefix(open, "?") {
		return appURL
	}
	u, err := url.Parse(appURL)
	if err != nil {
		return appURL
	}
	u.RawQuery = strings.TrimPrefix(open, "?")
	return u.String()
}
