package autopilotlearn

import (
	"regexp"
	"strings"
	"unicode"
)

// The learning store keeps what the owner answered and later sends it to a model to
// update the profile. A password, PIN, API key or token must never get there, so
// every pair passes one screen in AddPairs, which is where the live answers, the
// Stand cards, the question forms, the corrections and the import of past
// conversations all end up. A pair that holds a secret is skipped whole; the
// orchestrator's surrounding message is left out when it holds a value.
//
// The screen errs towards skipping: a dropped pair only costs one lesson.

// secretWord matches a word that asks for, or names, a secret.
var secretWord = regexp.MustCompile(`(?i)(^|[^\p{L}])(pass(word|words|phrase|code)?|passwd|pwd|pin|pincode|secrets?|tokens?|api[ _-]?keys?|apikeys?|access[ _-]?keys?|private[ _-]?keys?|credentials?|wachtwoord|passwort|mot de passe|contrase[nñ]a|senha)($|[^\p{L}])`)

// secretValue matches strings that are a key or token on their own.
var secretValue = regexp.MustCompile(`(?i)` +
	`-----BEGIN [A-Z ]*PRIVATE KEY-----` +
	`|\bsk-ant-[a-z0-9_-]{8,}` +
	`|\bsk-[a-z0-9_-]{16,}` +
	`|\bgh[pousr]_[a-z0-9]{20,}` +
	`|\bgithub_pat_[a-z0-9_]{20,}` +
	`|\bglpat-[a-z0-9_-]{16,}` +
	`|\bxox[abprs]-[a-z0-9-]{10,}` +
	`|\b(?:akia|asia)[0-9a-z]{16}\b` +
	`|\baiza[0-9a-z_-]{30,}` +
	`|\bnpm_[a-z0-9]{30,}` +
	`|\b[sprk]k_(?:live|test)_[a-z0-9]{16,}` +
	`|\beyj[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}` +
	`|\bbearer\s+[a-z0-9._~+/-]{20,}` +
	`|://[^/\s:@]+:[^/\s@]+@`)

// secretAssignment matches "password: value" or "token=value" in free text.
var secretAssignment = regexp.MustCompile(`(?i)(^|[^\p{L}])(password|passwd|pwd|secret|token|api[ _-]?key|apikey|access[ _-]?key|pin)\s*[:=]\s*["']?[^\s"',;]{6,}`)

// secretStatement matches a sentence that hands over a secret: "the password is x",
// "my pin = x". A sentence that merely mentions the word does not match.
var secretStatement = regexp.MustCompile(`(?i)(^|[^\p{L}])(password|passwd|pwd|passphrase|pin|secret|token|api[ _-]?key|apikey|access[ _-]?key|wachtwoord|passwort)\s*(is|was|=|:|is:|wordt|ist)\s*["']?[^\s"',;.]{4,}`)

// plainWords are common words of a sentence. An answer of several words that holds
// one is prose ("Yes, change the password later"), not a typed secret.
var plainWords = map[string]bool{
	"the": true, "a": true, "an": true, "to": true, "it": true, "and": true, "or": true, "do": true, "not": true,
	"i": true, "we": true, "you": true, "my": true, "me": true, "for": true, "with": true, "later": true, "use": true,
	"change": true, "keep": true, "please": true, "yes": true, "no": true, "this": true, "that": true, "is": true,
	"are": true, "be": true, "on": true, "in": true, "of": true, "just": true, "now": true, "first": true, "then": true,
}

// confirmations are one-word choices that are never a typed secret.
var confirmations = map[string]bool{
	"yes": true, "no": true, "y": true, "n": true, "ok": true, "okay": true, "true": true, "false": true, "ja": true,
	"nee": true, "oui": true, "non": true, "si": true, "sí": true, "sim": true, "não": true, "да": true, "нет": true,
	"skip": true, "cancel": true, "continue": true, "later": true, "none": true, "never": true, "always": true,
	"approve": true, "deny": true, "allow": true, "decline": true, "accept": true, "reject": true, "retry": true,
	"stop": true, "go": true, "proceed": true, "done": true,
}

var camelBoundary = regexp.MustCompile(`([a-z0-9])([A-Z])`)

// namesSecret reports whether text names a secret; a camelCase key such as
// deployToken is read as separate words.
func namesSecret(text string) bool {
	return secretWord.MatchString(text) || secretWord.MatchString(camelBoundary.ReplaceAllString(text, "$1 $2"))
}

// AskedForSecret reports whether a form field named by label (its title or key)
// holds a secret: the name asks for one and the value is a free value rather than
// a plain choice. The chat uses it for the fields of a question form.
func AskedForSecret(label, value string, options []string) bool {
	return namesSecret(label) && !isPlainChoice(value, options)
}

// HoldsSecret reports whether the pair must not be stored.
func (p Pair) HoldsSecret() bool {
	if holdsKeyOrToken(p.Question) || holdsKeyOrToken(p.Answer) || secretStatement.MatchString(p.Answer) {
		return true
	}
	lines := strings.Split(strings.ReplaceAll(p.Answer, "\r\n", "\n"), "\n")
	labelled := false
	for _, line := range lines {
		label, value, ok := splitLabel(line)
		if !ok {
			continue
		}
		labelled = true
		if AskedForSecret(label, value, p.Options) {
			return true
		}
	}
	// A bare answer takes its meaning from the question that asked for it.
	if !labelled && namesSecret(p.Question) && !isPlainChoice(p.Answer, p.Options) {
		return true
	}
	return false
}

// withoutSecretContext drops the orchestrator's message, and what was read from it,
// when it holds a key or token: it would otherwise be stored and sent along.
func (p Pair) withoutSecretContext() Pair {
	if holdsKeyOrToken(p.Context) || secretAssignment.MatchString(p.Context) ||
		holdsKeyOrToken(p.Recommendation) || anyHoldsKeyOrToken(p.Options) {
		p.Context, p.Options, p.Recommendation = "", nil, ""
	}
	return p
}

func anyHoldsKeyOrToken(list []string) bool {
	for _, item := range list {
		if holdsKeyOrToken(item) {
			return true
		}
	}
	return false
}

// splitLabel reads one "Label: value" line, the shape a question form answer has.
func splitLabel(line string) (label, value string, ok bool) {
	label, value, ok = strings.Cut(line, ":")
	label, value = strings.TrimSpace(label), strings.TrimSpace(value)
	if !ok || label == "" || value == "" || len([]rune(label)) > 60 {
		return "", "", false
	}
	return label, value, true
}

// isPlainChoice reports whether an answer is a choice that is not a typed secret: one
// of the offered options, a yes/no style word, a very short answer, or a sentence.
func isPlainChoice(value string, options []string) bool {
	value = strings.TrimSpace(value)
	lower := strings.ToLower(value)
	for _, option := range options {
		if strings.EqualFold(strings.TrimSpace(option), value) {
			return true
		}
	}
	if len([]rune(value)) <= 2 || confirmations[strings.Trim(lower, ".!")] {
		return true
	}
	words := strings.Fields(lower)
	if len(words) < 3 {
		return false
	}
	for _, word := range words {
		if plainWords[strings.TrimFunc(word, func(r rune) bool { return !unicode.IsLetter(r) && r != '\'' })] {
			return true
		}
	}
	return false
}

// holdsKeyOrToken reports whether the text contains a known key or token format,
// a credentialed URL, or a long mixed token that no sentence would hold.
func holdsKeyOrToken(text string) bool {
	if text == "" {
		return false
	}
	if secretValue.MatchString(text) {
		return true
	}
	for _, field := range strings.FieldsFunc(text, func(r rune) bool {
		return !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == '+' || r == '/' || r == '=' || r == '.' || r == ':')
	}) {
		if looksLikeGenericToken(field) {
			return true
		}
	}
	return false
}

// looksLikeGenericToken is the fallback for a key with no known prefix: 24 or more
// characters of one run, with digits and letters mixed. Commit hashes (40 or 64 hex
// digits), paths, URLs and hyphenated names are not tokens.
func looksLikeGenericToken(field string) bool {
	field = strings.Trim(field, "=.:-_/")
	// Paths, URLs, file names and versions hold these separators; the known formats
	// that do (a JWT, a credentialed URL) are matched by secretValue.
	if len(field) < 24 || strings.ContainsAny(field, "/.:") {
		return false
	}
	var upper, lower, digit, other int
	hex := true
	for _, r := range field {
		switch {
		case r >= 'A' && r <= 'Z':
			upper++
		case r >= 'a' && r <= 'z':
			lower++
		case r >= '0' && r <= '9':
			digit++
		default:
			other++
		}
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f' || r >= 'A' && r <= 'F') {
			hex = false
		}
	}
	if digit < 2 || upper+lower == 0 {
		return false
	}
	if hex && (len(field) == 40 || len(field) == 64) {
		return false
	}
	// A hyphenated or snake-case name in one case is a slug, not a key.
	if other > 0 && (upper == 0 || lower == 0) && !strings.Contains(field, "=") {
		return false
	}
	return true
}
