package mail

import (
	"encoding/json"
	"strings"
	"unicode"
)

// Problem is one thing wrong with what the owner pasted, in plain Dutch.
type Problem struct {
	// Field is "client_id", "client_secret" or "" when it is about both.
	Field string
	Text  string
}

const clientIDSuffix = ".apps.googleusercontent.com"

func unquote(s string) string {
	s = strings.TrimSpace(s)
	s = strings.Trim(s, "\"'`")
	return strings.TrimSpace(s)
}

func hasSpace(s string) bool {
	for _, r := range s {
		if unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

// CleanClient reads what the owner pasted for the client of their own Google
// project. It accepts the id and the secret in their own fields, or the whole
// downloaded JSON file in the first field, and says in plain Dutch what is wrong.
// It checks the look of the values only; whether Google knows them is checked when
// they are saved.
func CleanClient(idField, secretField string) (id, secret string, problems []Problem) {
	idField, secretField = strings.TrimSpace(idField), strings.TrimSpace(secretField)
	if strings.HasPrefix(idField, "{") {
		var file struct {
			Installed *struct {
				ID     string `json:"client_id"`
				Secret string `json:"client_secret"`
			} `json:"installed"`
			Web *struct {
				ID string `json:"client_id"`
			} `json:"web"`
		}
		if err := json.Unmarshal([]byte(idField), &file); err != nil {
			return "", "", []Problem{{"client_id", "Dit lijkt een bestand, maar ik kan het niet lezen. Plak alleen het client-ID, of het hele bestand zoals je het downloadde."}}
		}
		switch {
		case file.Installed != nil:
			idField, secretField = file.Installed.ID, file.Installed.Secret
		case file.Web != nil:
			return "", "", []Problem{{"", "Dit is een client van het type 'Webtoepassing'. Maak in Google een nieuwe client van het type 'Desktop-app' en gebruik die."}}
		default:
			return "", "", []Problem{{"client_id", "In dit bestand staat geen client. Download het bestand opnieuw van de pagina 'Clients'."}}
		}
	}
	id, secret = unquote(idField), unquote(secretField)

	if strings.HasSuffix(secret, clientIDSuffix) && !strings.HasSuffix(id, clientIDSuffix) {
		return "", "", []Problem{{"", "Het client-ID en het clientgeheim staan omgekeerd. Het ID eindigt op .apps.googleusercontent.com."}}
	}
	switch {
	case id == "":
		problems = append(problems, Problem{"client_id", "Vul het client-ID in. Je vindt het bij je client in Google."})
	case hasSpace(id):
		problems = append(problems, Problem{"client_id", "In het client-ID staat een spatie of regeleinde. Kopieer het opnieuw, alleen het ID zelf."})
	case !strings.HasSuffix(id, clientIDSuffix):
		problems = append(problems, Problem{"client_id", "Een client-ID eindigt op .apps.googleusercontent.com. Dit is iets anders; kopieer het ID van je client opnieuw."})
	case len(id) < len(clientIDSuffix)+8:
		problems = append(problems, Problem{"client_id", "Dit client-ID is te kort. Kopieer het helemaal."})
	}
	switch {
	case secret == "":
		problems = append(problems, Problem{"client_secret", "Vul het clientgeheim in. Het staat naast het ID bij je client in Google."})
	case hasSpace(secret):
		problems = append(problems, Problem{"client_secret", "In het clientgeheim staat een spatie of regeleinde. Kopieer het opnieuw, alleen het geheim zelf."})
	case secret == id:
		problems = append(problems, Problem{"client_secret", "Je hebt hier het client-ID nog eens geplakt. Hier hoort het clientgeheim."})
	case len(secret) < 16:
		problems = append(problems, Problem{"client_secret", "Dit clientgeheim is te kort. Kopieer het helemaal."})
	}
	if len(problems) > 0 {
		return "", "", problems
	}
	return id, secret, nil
}
