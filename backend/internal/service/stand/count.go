package stand

import (
	"context"
	"sort"
	"strings"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// WaitingCount is how many things wait on the owner, as the phone app counts
// them on its Voor jou tab and on the icon badge: the number of cards a client
// shows under "decide", "test" and "do", plus the waits AO derives itself (an
// approval, a question, a usage-limit prompt, a parked Autopilot item).
//
// The rules are those of buildVoorJou (frontend/src/pwa/lib/voor-jou.ts) and
// the Stand board it uses; waiting_count_parity_test.go and the phone's own
// test read the same cases, so the two cannot drift apart unseen.
func (s *Service) WaitingCount(ctx context.Context) (int, error) {
	view, err := s.List(ctx, ListFilter{})
	if err != nil {
		return 0, err
	}
	items := make([]domain.StandItem, 0, len(view.Items))
	for _, item := range view.Items {
		items = append(items, item.StandItem)
	}
	auto := 0
	for _, item := range view.Auto {
		if item.Group == domain.StandGroupYou {
			auto++
		}
	}
	return CountWaiting(items, auto), nil
}

// CountWaiting counts the cards that wait on the owner among the stored items,
// plus the number of derived waits. It is pure, for the parity test.
func CountWaiting(items []domain.StandItem, derivedWaits int) int {
	mine := make([]domain.StandItem, 0, len(items))
	for _, item := range items {
		if item.Group == domain.StandGroupYou {
			mine = append(mine, item)
		}
	}
	// Open first, newest first: the order the board lays them out in.
	sort.SliceStable(mine, func(i, j int) bool {
		if mine[i].StillWaits() != mine[j].StillWaits() {
			return mine[i].StillWaits()
		}
		return mine[i].UpdatedAt.After(mine[j].UpdatedAt)
	})
	count := derivedWaits
	seen := map[string]bool{}
	for _, item := range mine {
		category := item.EffectiveCategory()
		if item.Answered() || category == domain.StandCategoryDecide {
			// An answered item and a decision are never grouped.
			if item.StillWaits() && wantsAnswer(category) && !setAside(item) {
				count++
			}
			continue
		}
		keys := groupKeys(item, category)
		joined := false
		for _, key := range keys {
			if seen[key] {
				joined = true
			}
		}
		for _, key := range keys {
			seen[key] = true
		}
		// Items that say the same thing are one card: its newest version counts.
		if !joined && wantsAnswer(category) && !setAside(item) {
			count++
		}
	}
	return count
}

// wantsAnswer is the sections that count: what to decide, test or do.
func wantsAnswer(category domain.StandCategory) bool {
	return category == domain.StandCategoryDecide || category == domain.StandCategoryTest || category == domain.StandCategoryDo
}

// setAside is an item the owner said is still needed and that has not changed
// since: the phone lists it under Later, not under what waits.
func setAside(item domain.StandItem) bool {
	return !item.KeptAt.IsZero() && !item.KeptAt.Before(item.UpdatedAt)
}

func groupKeys(item domain.StandItem, category domain.StandCategory) []string {
	var keys []string
	if title := normalizedTitle(item.Title); title != "" {
		keys = append(keys, string(category)+"\ntitle\n"+title)
	}
	if link := strings.TrimRight(item.Link, "/"); link != "" {
		keys = append(keys, string(category)+"\nlink\n"+link)
	}
	return keys
}

// normalizedTitle lower-cases a title and turns every run of punctuation,
// symbols and spaces into one space, like the phone does.
func normalizedTitle(title string) string {
	var b strings.Builder
	gap := false
	for _, r := range strings.ToLower(title) {
		if unicode.IsPunct(r) || unicode.IsSymbol(r) || unicode.IsSpace(r) {
			gap = true
			continue
		}
		if gap {
			b.WriteByte(' ')
			gap = false
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}
