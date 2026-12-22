package autopilotlearn

import (
	"context"
	"strings"
	"testing"
	"time"
)

// Secret-looking values are built at run time so no real-looking key sits in the source.
func fakeKey(prefix string, n int) string { return prefix + strings.Repeat("aB3dE5fG7h", n) }

func TestHoldsSecret(t *testing.T) {
	jwt := "eyJ" + strings.Repeat("a", 10) + "." + "eyJ" + strings.Repeat("b", 10) + "." + strings.Repeat("c", 12)
	cases := []struct {
		name string
		pair Pair
		want bool
	}{
		// What is skipped.
		{"password asked in the question, free value", Pair{Question: "Enter the admin password", Answer: "hunter2hunter2"}, true},
		{"api key asked in the question, free value", Pair{Question: "What is the API key for the staging server?", Answer: "abc123xyz"}, true},
		{"pin asked in the question", Pair{Question: "Type your PIN", Answer: "4821"}, true},
		{"secret asked in the question", Pair{Question: "Paste the client secret", Answer: "opensesame42"}, true},
		{"token field in a form answer", Pair{Question: "Fill in the deploy settings", Answer: "Region: eu-west\nDeploy token: x9y8z7w6"}, true},
		{"password field in a form answer", Pair{Question: "Settings", Answer: "Password: hunter2hunter2"}, true},
		{"dutch wachtwoord", Pair{Question: "Wat is het wachtwoord?", Answer: "geheim1234"}, true},
		{"github token as the answer", Pair{Question: "Which credentials?", Answer: fakeKey("ghp_", 3)}, true},
		{"anthropic key inside a sentence", Pair{Question: "Which key?", Answer: "use " + fakeKey("sk-ant-", 3) + " please"}, true},
		{"jwt as the answer", Pair{Question: "Which one?", Answer: jwt}, true},
		{"pem private key", Pair{Question: "Which key?", Answer: "-----BEGIN RSA PRIV" + "ATE KEY-----\nMIIE"}, true},
		{"bearer header", Pair{Question: "Header?", Answer: "Authorization: Bearer " + strings.Repeat("a1B2c3", 6)}, true},
		{"url with credentials", Pair{Question: "Which database?", Answer: "postgres://admin:" + "pw12345@db.internal/app"}, true},
		{"long mixed token with no known prefix", Pair{Question: "Which one?", Answer: strings.Repeat("aB3dE5fG7h", 3)}, true},
		{"a key in the question", Pair{Question: "Is " + fakeKey("ghp_", 3) + " the right one?", Answer: "no"}, true},

		{"a sentence that hands over the password", Pair{Question: "Can you log in?", Answer: "the password is hunter2"}, true},
		{"a pin given in a sentence", Pair{Question: "Unlock?", Answer: "my pin = 4821, use it"}, true},

		// What is kept: normal choices that only mention such a word.
		{"yes, change the password later", Pair{Question: "Reset the password now?", Answer: "Yes, change the password later"}, false},
		{"yes to a token question", Pair{Question: "Rotate the API token?", Answer: "Yes"}, false},
		{"offered option", Pair{Question: "Which token type?", Answer: "Personal access", Options: []string{"Personal access", "Fine-grained"}}, false},
		{"short choice", Pair{Question: "Which secret store? 1. Vault 2. SOPS", Answer: "2"}, false},
		{"sentence about a pin", Pair{Question: "How should we pin the dependency?", Answer: "pin it to the exact version for now"}, false},
		{"ordinary decision", Pair{Question: "Patch or refactor?", Answer: "patch"}, false},
		{"commit hash", Pair{Question: "Which commit?", Answer: "revert " + strings.Repeat("a1b2c3d4e5", 4)}, false},
		{"branch slug", Pair{Question: "Which branch?", Answer: "ao/agent-ayoeb-106/autonomous-mode-visible-strip-2026"}, false},
		{"url", Pair{Question: "Which page?", Answer: "https://github.com/ayoebeb/agent-ayoeb/pull/102"}, false},
		{"form with a plain labelled field", Pair{Question: "Settings", Answer: "Approach: patch\nScope: api, cli"}, false},
		{"token field whose value is an offered choice", Pair{Question: "Settings", Answer: "Token expiry: 24h", Options: []string{"1h", "24h"}}, false},
	}
	for _, c := range cases {
		if got := c.pair.HoldsSecret(); got != c.want {
			t.Errorf("%s: HoldsSecret = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestAskedForSecretUsesTheFieldName(t *testing.T) {
	if !AskedForSecret("API key", "abc123xyz", nil) || !AskedForSecret("PIN", "4821", nil) {
		t.Fatal("a field named for a key or PIN with a free value must count")
	}
	if AskedForSecret("API key", "Yes", nil) || AskedForSecret("Approach", "patch", nil) || AskedForSecret("Token expiry", "24h", []string{"24h"}) {
		t.Fatal("a plain choice, or a field not named for a secret, must not count")
	}
}

func TestAddPairsSkipsSecretsAndCleansTheContext(t *testing.T) {
	st := newStore(t)
	added, err := st.AddPairs([]Pair{
		{Project: "p", Question: "Enter the admin password", Answer: "hunter2hunter2", At: t0},
		{Project: "p", Question: "Reset the password now?", Answer: "Yes, change the password later", At: t0},
		{
			Project: "p", Question: "Patch or refactor?", Answer: "patch", At: t0,
			Context: "Use this: export TOKEN=" + fakeKey("", 3) + "\n1. Patch\n2. Refactor", Options: []string{"Patch", "Refactor"}, Recommendation: "Patch",
		},
	})
	if err != nil || added != 2 {
		t.Fatalf("added = %d, err = %v, want the two safe pairs", added, err)
	}
	for _, p := range st.Pairs() {
		if strings.Contains(p.Answer, "hunter2") {
			t.Fatalf("a secret was stored: %+v", p)
		}
		if p.Question == "Patch or refactor?" && (p.Context != "" || len(p.Options) != 0 || p.Recommendation != "") {
			t.Fatalf("the context holding a value was kept: %+v", p)
		}
	}
}

// Every route into the store passes the same screen.
func TestEveryRouteIntoTheStoreSkipsSecrets(t *testing.T) {
	st := newStore(t)
	svc := NewService(ServiceDeps{
		Store: st, Learner: NewLearner(st, nil, nil), Background: func(f func()) { f() }, Clock: func() time.Time { return t0 },
	})
	secret := fakeKey("ghp_", 3)
	svc.RecordAnswer(context.Background(), "p", "orch", "Which token?", secret)                    // a typed answer, or a question form
	svc.RecordAnswer(context.Background(), "p", "orch", "Enter the database password", "pw12345x") // a free value for a password question
	svc.RecordCard(CardAnswer{Project: "p", Item: "i", Revision: "r", Title: "Deploy key", Answer: secret, At: t0})
	svc.RecordCorrection(context.Background(), "p", "orch", "Which token?", secret)
	if _, err := st.AddPairs([]Pair{{Project: "p", Source: SourceImport, Question: "Paste the API key", Answer: "k3y-v4lue-0987", At: t0}}); err != nil { // the import
		t.Fatal(err)
	}
	if got := st.Pairs(); len(got) != 0 {
		t.Fatalf("stored %d pairs that hold a secret: %+v", len(got), got)
	}
	// A normal answer through the same routes still lands.
	svc.RecordAnswer(context.Background(), "p", "orch", "Rotate the token?", "Yes, change the password later")
	if got := st.Pairs(); len(got) != 1 {
		t.Fatalf("a normal answer was lost: %+v", got)
	}
}

func TestPairsWithSecretsInATranscriptAreNotImported(t *testing.T) {
	secret := fakeKey("sk-ant-", 3)
	pairs, err := ParseTranscript(context.Background(), strings.NewReader(transcript(
		asstWaiting("Which key should I use?", "Which key should I use?"),
		human(secret, "2026-11-20T10:00:00Z"),
	)), "p", "orch")
	if err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	if n, _ := st.AddPairs(pairs); n != 0 {
		t.Fatalf("stored %d pairs from a transcript answer that is a key", n)
	}
}
