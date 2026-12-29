import { describe, expect, it } from "vitest";
import { isBankOrPaymentSite, isEmailAccountHost, isLookalikeHost, mayAlwaysAllowCode, mayAutoSignIn, parseInspection, parseSignInOrigin, sameOrigin } from "./browser-signin-policy";

describe("sign-in origin", () => {
	it("accepts https and returns the exact origin", () => {
		expect(parseSignInOrigin("https://login.example.test/path?x=1#y")).toEqual({
			origin: "https://login.example.test",
			host: "login.example.test",
			lookalike: false,
		});
	});

	it("accepts http only on this computer", () => {
		expect(parseSignInOrigin("http://localhost:3000/login")?.origin).toBe("http://localhost:3000");
		expect(parseSignInOrigin("http://127.0.0.1:8080/")?.origin).toBe("http://127.0.0.1:8080");
		expect(parseSignInOrigin("http://app.localhost/")?.origin).toBe("http://app.localhost");
		expect(parseSignInOrigin("http://example.test/login")).toBeNull();
		expect(parseSignInOrigin("http://192.168.1.5/login")).toBeNull();
	});

	it("refuses other schemes, user info and garbage", () => {
		for (const raw of ["file:///etc/passwd", "ftp://example.test", "javascript:alert(1)", "about:blank", "data:text/html,x", "https://user:pw@example.test/", "", "not a url", undefined, null]) {
			expect(parseSignInOrigin(raw as string)).toBeNull();
		}
	});

	it("treats scheme, host and port as the origin", () => {
		expect(sameOrigin("https://example.test/a", "https://example.test/b")).toBe(true);
		expect(sameOrigin("https://example.test", "https://example.test:8443")).toBe(false);
		expect(sameOrigin("https://example.test", "http://localhost")).toBe(false);
		expect(sameOrigin("https://example.test", "https://example.test.evil.test")).toBe(false);
		expect(sameOrigin("https://example.test", "https://www.example.test")).toBe(false);
	});

	it("marks punycode names as lookalikes", () => {
		// "аpple" with a Cyrillic first letter travels as an xn-- name.
		const url = new URL("https://\u0430pple.test/");
		expect(isLookalikeHost(url.hostname)).toBe(true);
		expect(parseSignInOrigin(url.href)?.lookalike).toBe(true);
		expect(isLookalikeHost("apple.test")).toBe(false);
	});
});

describe("sign in by itself", () => {
	it("is never offered on payment and password manager sites (Chrome mode's deny list)", () => {
		for (const host of ["paypal.com", "www.paypal.com", "accounts.google.com", "stripe.com", "dashboard.stripe.com", "bitwarden.com", "vault.bitwarden.com", "1password.com", "lastpass.com", "pay.google.com"]) {
			expect(mayAutoSignIn(host)).toBe(false);
		}
		expect(mayAutoSignIn("example.test")).toBe(true);
		// A name that only ends the same way is a different site.
		expect(mayAutoSignIn("notpaypal.com")).toBe(true);
	});
});

describe("always allow the sign-in code from email", () => {
	it("is never offered on payment, password manager or email account sites", () => {
		for (const host of ["paypal.com", "dashboard.stripe.com", "vault.bitwarden.com", "mail.google.com", "outlook.live.com", "login.live.com", "mail.proton.me", "webmail.mail.yahoo.com"]) {
			expect(mayAlwaysAllowCode(host), host).toBe(false);
		}
		expect(isEmailAccountHost("mail.google.com")).toBe(true);
		expect(isEmailAccountHost("notmail.google.com.example.test")).toBe(false);
		expect(mayAlwaysAllowCode("example.test")).toBe(true);
		expect(mayAlwaysAllowCode("shop.example.test")).toBe(true);
	});
});

describe("page inspection", () => {
	it("reads what the page script returns, and nothing else", () => {
		expect(parseInspection(JSON.stringify({ password: 1, code: 0, text: 1, captcha: false, getForm: false }))).toEqual({ password: 1, code: 0, text: 1, captcha: false, getForm: false });
		expect(parseInspection("nope")).toBeNull();
		expect(parseInspection(42)).toBeNull();
	});
});

describe("banks and payment sites", () => {
	it("never sign in by itself and never get 'always' for a code, the Dutch banks included", () => {
		for (const host of [
			"mijn.ing.nl",
			"www.ing.nl",
			"bankieren.ing.nl",
			"ing.com",
			"www.rabobank.nl",
			"bankieren.rabobank.nl",
			"www.abnamro.nl",
			"www.sns.nl",
			"www.asnbank.nl",
			"www.regiobank.nl",
			"www.bunq.com",
			"www.knab.nl",
			"www.triodos.nl",
			"www.vanlanschot.nl",
			"www.handelsbanken.nl",
			"mollie.com",
			"dashboard.stripe.com",
			"www.paypal.com",
			"www.wise.com",
			"ebanking.example.ch",
			"mijn.bankieren.example.nl",
		]) {
			expect(isBankOrPaymentSite(host), host).toBe(true);
			expect(mayAutoSignIn(host), host).toBe(false);
			expect(mayAlwaysAllowCode(host), host).toBe(false);
		}
	});

	it("leaves ordinary sites alone, also names that only contain a bank's name", () => {
		for (const host of ["web.whatsapp.com", "login.example.test", "notaing.nl.example.test", "banking-news.example.test", "ing.nl.evil.test"]) {
			expect(isBankOrPaymentSite(host), host).toBe(false);
			expect(mayAutoSignIn(host), host).toBe(true);
		}
	});
});
