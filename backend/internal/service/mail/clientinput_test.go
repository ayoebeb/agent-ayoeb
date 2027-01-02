package mail

import (
	"strings"
	"testing"
)

const (
	goodID     = "1234567890-abcdefghijklmnop.apps.googleusercontent.com"
	goodSecret = "GOCSPX-abcdefghijklmnopqrstuv"
)

func TestCleanClientSaysInPlainDutchWhatIsWrong(t *testing.T) {
	cases := []struct {
		name, id, secret, want string
	}{
		{"empty id", "", goodSecret, "Vul het client-ID in"},
		{"empty secret", goodID, "", "Vul het clientgeheim in"},
		{"space in id", "1234567890 abc.apps.googleusercontent.com", goodSecret, "spatie"},
		{"newline in secret", goodID, "GOCSPX-abcdefgh\nijklmnopqrstuv", "spatie of regeleinde"},
		{"no suffix", "1234567890-abcdefghijklmnop", goodSecret, "eindigt op .apps.googleusercontent.com"},
		{"id pasted twice", goodID, goodID, "nog eens geplakt"},
		{"swapped", goodSecret, goodID, "omgekeerd"},
		{"short secret", goodID, "abc", "te kort"},
		{"not json", "{kapot", "", "niet lezen"},
		{"web client", `{"web":{"client_id":"` + goodID + `"}}`, "", "Desktop-app"},
		{"no client in file", `{"other":{}}`, "", "geen client"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			id, secret, problems := CleanClient(c.id, c.secret)
			if len(problems) == 0 || id != "" || secret != "" {
				t.Fatalf("expected a problem, got id=%q secret=%q", id, secret)
			}
			var all []string
			for _, p := range problems {
				all = append(all, p.Text)
			}
			if !strings.Contains(strings.Join(all, " "), c.want) {
				t.Fatalf("problems = %v, want one with %q", all, c.want)
			}
		})
	}
}

func TestCleanClientAcceptsTheValuesOrTheDownloadedFile(t *testing.T) {
	for name, in := range map[string][2]string{
		"fields":     {goodID, goodSecret},
		"padded":     {"  " + goodID + "\n", "\t" + goodSecret + " "},
		"quoted":     {`"` + goodID + `"`, `'` + goodSecret + `'`},
		"whole file": {`{"installed":{"client_id":"` + goodID + `","client_secret":"` + goodSecret + `","redirect_uris":["http://localhost"]}}`, ""},
	} {
		id, secret, problems := CleanClient(in[0], in[1])
		if len(problems) != 0 || id != goodID || secret != goodSecret {
			t.Fatalf("%s: id=%q secret=%q problems=%v", name, id, secret, problems)
		}
	}
}
