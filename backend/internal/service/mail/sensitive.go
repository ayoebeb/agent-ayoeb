package mail

import (
	"regexp"
	"strings"
	"unicode"
)

// What is never sent to the model: sign-in and verification codes, and mail from a
// bank, a payment service, the tax office or DigiD. The test runs on the sender, the
// subject and the first lines, before anything is stored for a run. It matches
// whole words and whole parts of an address, never part of a word: "info@catering"
// is not "ing", "idealiter" is not "ideal". Mail the owner needs to act on (an
// invoice, the market office, a supplier's open balance) is not in the lists.
var (
	// sensitivePhrases are whole words or whole phrases (spaces stand for any
	// punctuation) that mark a code or a bank, payment, tax or DigiD mail.
	sensitivePhrases = []string{
		// codes and sign-in
		"verification", "verificatie", "verificatiecode", "activatiecode", "verify", "verifieer", "one time", "otp", "2fa", "two factor", "twee staps",
		"security code", "beveiligingscode", "bevestigingscode", "inlogcode", "login code", "sign in code", "signin code",
		"passcode", "pincode", "pin code", "wachtwoord", "password", "kode verifikasi", "kode otp", "reset link",
		"eenmalige code", "your code", "je code", "uw code",
		// banks and payment services
		"bank", "banking", "bankieren", "internetbankieren", "bankpas", "betaalpas", "iban", "credit card", "creditcard",
		"paypal", "revolut", "bunq", "stripe", "sumup", "tikkie", "ideal", "mastercard", "visa",
		// tax and DigiD
		"belastingdienst", "belasting", "digid", "mijnoverheid", "tax return", "tax office", "pajak",
	}
	// sensitiveLabels are whole labels of the sender's domain ("ing" in mail.ing.nl).
	sensitiveLabels = []string{
		"ing", "rabobank", "abnamro", "bunq", "knab", "asnbank", "snsbank", "triodos", "bank", "paypal", "wise", "revolut",
		"stripe", "sumup", "adyen", "mollie", "bca", "klikbca", "mandiri", "bni", "bri", "cimb", "cimbniaga", "permata",
		"ovo", "gopay", "dana", "belastingdienst", "digid", "overheid", "rijksoverheid", "pajak", "gov",
	}
	ibanLike  = regexp.MustCompile(`(?i)\b[a-z]{2}\d{2}(?: ?[a-z0-9]{4}){3,7}(?: ?[a-z0-9]{1,4})?\b`)
	looseCode = regexp.MustCompile(`\b\d{4,8}\b`)
	longDigit = regexp.MustCompile(`\d[\d .-]{4,}\d`)
)

// words lowercases text and reduces everything but letters and digits to single
// spaces, with a space at both ends, so a phrase is found only as whole words.
func words(s string) string {
	var b strings.Builder
	b.WriteByte(' ')
	space := true
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			space = false
			continue
		}
		if !space {
			b.WriteByte(' ')
			space = true
		}
	}
	if !space {
		b.WriteByte(' ')
	}
	return b.String()
}

// Sensitive says whether a mail must stay away from the model.
func Sensitive(from, subject, start string) bool {
	if _, domain, ok := strings.Cut(address(from), "@"); ok {
		for _, label := range strings.Split(domain, ".") {
			for _, bad := range sensitiveLabels {
				if label == bad {
					return true
				}
			}
		}
	}
	// The sender's display name counts too ("Mijn Bank", "Belastingdienst").
	text := words(subject + " " + start + " " + displayName(from))
	for _, p := range sensitivePhrases {
		if strings.Contains(text, " "+p+" ") {
			return true
		}
	}
	if ibanLike.MatchString(subject + " " + start) {
		return true
	}
	// A short number in a mail that talks about a code is a code whatever the
	// language, also in compounds ("smscode 4821", "toegangscode 5512").
	if looseCode.MatchString(text) && mentionsCode(text) {
		return true
	}
	return false
}

// plainCodes are code words that are no secret and fill order and delivery mail: a
// mail is not held back for these alone. Any other code word in the mail still counts.
var plainCodes = map[string]bool{
	"postcode": true, "postcodes": true,
	"barcode": true, "barcodes": true,
	"streepjescode": true, "streepjescodes": true,
	"artikelcode": true, "artikelcodes": true,
}

// mentionsCode says whether any word is, or ends in, "code" or "kode", apart from the
// plain ones above.
func mentionsCode(text string) bool {
	for _, w := range strings.Fields(text) {
		if plainCodes[w] {
			continue
		}
		if strings.HasSuffix(w, "code") || strings.HasSuffix(w, "kode") ||
			strings.HasSuffix(w, "codes") || strings.HasSuffix(w, "kodes") {
			return true
		}
	}
	return false
}

// displayName is the name part of a From header; without one, the whole header.
func displayName(from string) string {
	if i := strings.Index(from, "<"); i > 0 {
		return from[:i]
	}
	return from
}

// redactNumbers hides long numbers (account, card and reference numbers) in what
// is sent.
func redactNumbers(s string) string {
	return longDigit.ReplaceAllStringFunc(s, func(m string) string {
		n := 0
		for _, r := range m {
			if r >= '0' && r <= '9' {
				n++
			}
		}
		if n >= 6 {
			return "…"
		}
		return m
	})
}
