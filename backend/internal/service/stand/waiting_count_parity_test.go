package stand

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type parityItem struct {
	ID          string               `json:"id"`
	Group       domain.StandGroup    `json:"group"`
	Category    domain.StandCategory `json:"category"`
	Title       string               `json:"title"`
	Link        string               `json:"link"`
	Command     string               `json:"command"`
	Due         string               `json:"due"`
	Options     []domain.StandOption `json:"options"`
	AnsweredAt  time.Time            `json:"answeredAt"`
	KeptAt      time.Time            `json:"keptAt"`
	UpdatedAt   time.Time            `json:"updatedAt"`
	Unconfirmed bool                 `json:"unconfirmed"`
}

// parityNow is the moment a case is counted at when it names none. The cases are written in UTC.
const parityNow = "2027-01-01T13:00:00Z"

type parityCase struct {
	Name         string       `json:"name"`
	Now          string       `json:"now"`
	Items        []parityItem `json:"items"`
	DerivedWaits int          `json:"derivedWaits"`
	Expected     int          `json:"expected"`
}

// The phone counts what waits on the owner in TypeScript; the daemon counts it
// for the badge on a notification. Both read these cases and must agree.
func TestWaitingCountAgreesWithThePhone(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "waiting_count_cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []parityCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) < 5 {
		t.Fatalf("only %d cases", len(file.Cases))
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			items := make([]domain.StandItem, 0, len(c.Items))
			for _, in := range c.Items {
				items = append(items, domain.StandItem{
					ID: in.ID, Group: in.Group, Category: in.Category, Title: in.Title, Link: in.Link, Command: in.Command,
					Due: in.Due, Options: in.Options, AnsweredAt: in.AnsweredAt, KeptAt: in.KeptAt, UpdatedAt: in.UpdatedAt,
					Unconfirmed: in.Unconfirmed,
				})
			}
			at := c.Now
			if at == "" {
				at = parityNow
			}
			now, err := time.Parse(time.RFC3339, at)
			if err != nil {
				t.Fatal(err)
			}
			if got := CountWaiting(items, c.DerivedWaits, now); got != c.Expected {
				t.Fatalf("CountWaiting = %d, want %d", got, c.Expected)
			}
		})
	}
}
