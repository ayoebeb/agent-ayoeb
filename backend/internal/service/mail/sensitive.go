package mail

import (
	"regexp"
	"strings"
)

// What is never sent to the model: sign-in and verification codes, and mail from a
// bank, a payment service or an authority. The test runs on the sender, the subject
// and the first lines, before anything is stored for a run. A false hit only means a
// mail is not looked at, so the lists lean wide.
var (
	codeWords = []string{
		"verification", "verificatie", "verify", "verifieer", "one-time", "one time", "otp", "2fa", "two-factor",
		"twee-staps", "security code", "beveiligingscode", "bevestigingscode", "inlogcode", "login code", "sign-in code",
		"signin code", "passcode", "wachtwoord", "password", "kode verifikasi", "kode otp", "pin ", "tan ", "reset link",
		"eenmalige code", "eenmalig", "your code", "je code", "uw code",
	}
	bankWords = []string{
		"bank", "iban", "rekening", "saldo", "transaction", "transactie", "credit card", "creditcard", "debit", "betaalpas",
		"bankpas", "internetbankieren", "mobiel bankieren", "paypal", "wise", "revolut", "bunq", "stripe", "sumup", "mastercard",
		"visa ", "tikkie", "ideal", "belasting", "digid", "mijnoverheid", "pajak", "tax return", "tax office", "gemeente", "rijksoverheid",
		"kvk", "uwv", "politie", "court", "rechtbank", "incasso", "aanmaning", "betalingsachterstand",
	}
	bankDomains = []string{
		"ing.", "rabobank.", "abnamro.", "bunq.", "knab.", "asnbank.", "snsbank.", "triodos.", "paypal.", "wise.", "revolut.",
		"stripe.", "sumup.", "adyen.", "mollie.", "bca.", "klikbca.", "mandiri.", "bni.", "bri.", "cimb", "permata", "ovo.", "gopay", "dana.",
		"belastingdienst.", "digid.", "overheid.", "rijksoverheid.", "pajak.", ".gov", "kvk.", "uwv.",
	}
	longDigits = regexp.MustCompile(`\d[\d .-]{4,}\d`)
	ibanLike   = regexp.MustCompile(`(?i)\b[a-z]{2}\d{2} ?[a-z0-9]{4} ?[a-z0-9 ]{6,}\b`)
	looseCode  = regexp.MustCompile(`\b\d{4,8}\b`)
)

// Sensitive says whether a mail must stay away from the model.
func Sensitive(from, subject, start string) bool {
	addr := address(from)
	// The sender's display name counts too ("Mijn Bank", "Belastingdienst").
	text := strings.ToLower(subject + " " + start + " " + from + " " + addr)
	for _, d := range bankDomains {
		if strings.Contains(addr, d) {
			return true
		}
	}
	for _, w := range bankWords {
		if strings.Contains(text, w) {
			return true
		}
	}
	if ibanLike.MatchString(subject + " " + start) {
		return true
	}
	for _, w := range codeWords {
		if strings.Contains(text, w) {
			return true
		}
	}
	// A short number next to the word "code" is a code whatever the language.
	if looseCode.MatchString(text) && (strings.Contains(text, "code") || strings.Contains(text, "kode")) {
		return true
	}
	return false
}

// redactNumbers hides long numbers (account, card and reference numbers) in what
// is sent.
func redactNumbers(s string) string {
	return longDigits.ReplaceAllStringFunc(s, func(m string) string {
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
