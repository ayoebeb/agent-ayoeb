// Rules for the sign-in card that are decided in the main process from the live
// page, never from what an agent says. Pure functions, no Electron.
import { DEFAULT_SITE_POLICY, hostMatches } from "../browser-extension/policy";

export type SignInOrigin = { origin: string; host: string; lookalike: boolean };

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * The origin a sign-in may run on: https, or http on this computer only (a
 * password over plain http to another host would be readable on the network).
 * Anything with a user name or password in the address is refused.
 */
export function parseSignInOrigin(raw: string | undefined | null): SignInOrigin | null {
	if (!raw) return null;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.username || url.password) return null;
	const local = LOCAL_HOST.test(url.hostname) || url.hostname.endsWith(".localhost");
	if (url.protocol === "http:" && !local) return null;
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (!url.hostname) return null;
	return { origin: url.origin, host: url.hostname, lookalike: isLookalikeHost(url.hostname) };
}

/** A punycode label ("xn--") is how a name with look-alike letters travels; the card marks it. */
export function isLookalikeHost(host: string): boolean {
	return host
		.toLowerCase()
		.split(".")
		.some((label) => label.startsWith("xn--"));
}

// Banks and payment providers. The Chrome mode deny list above keeps agents out of
// a few payment sites altogether; this list is only for the sign-in card, which
// must never sign in by itself on a bank, never offer "always" for a code from
// email, and warns the owner on a QR card that signing in is not paying. It is a
// separate list on purpose: adding banks to the Chrome mode deny list would also
// stop agents from reading what the owner asked for after the owner signed in.
const BANK_AND_PAYMENT_HOSTS = [
	// Dutch banks and payment providers.
	"ing.nl",
	"ing.com",
	"ingbank.nl",
	"rabobank.nl",
	"rabo.nl",
	"abnamro.nl",
	"abnamro.com",
	"sns.nl",
	"asnbank.nl",
	"regiobank.nl",
	"bunq.com",
	"knab.nl",
	"triodos.nl",
	"triodos.com",
	"vanlanschot.nl",
	"vanlanschotkempen.com",
	"handelsbanken.nl",
	"nibc.nl",
	"moneyou.nl",
	"ideal.nl",
	"tikkie.me",
	"mollie.com",
	"adyen.com",
	"buckaroo.nl",
	"multisafepay.com",
	"sumup.com",
	"worldline.com",
	// Other banks, card and payment services, and crypto exchanges.
	"wise.com",
	"revolut.com",
	"n26.com",
	"klarna.com",
	"hsbc.com",
	"barclays.co.uk",
	"lloydsbank.com",
	"natwest.com",
	"santander.com",
	"bbva.com",
	"bnpparibas.com",
	"deutsche-bank.de",
	"commerzbank.de",
	"sparkasse.de",
	"postbank.de",
	"chase.com",
	"bankofamerica.com",
	"wellsfargo.com",
	"citi.com",
	"americanexpress.com",
	"coinbase.com",
	"binance.com",
	"kraken.com",
];

// A host such as ebanking.example.ch or mijn.bankieren.example.nl is a bank, even when
// the name is not in the list.
const BANKING_LABEL = /(^|\.)(e?banking|onlinebanking|internetbanking|bankieren|netbank)(\.|$)/i;

/** A bank, a payment provider, a crypto exchange, or a site on the Chrome mode deny list. */
export function isBankOrPaymentSite(host: string): boolean {
	return (
		DEFAULT_SITE_POLICY.deny.some((pattern) => hostMatches(host, pattern)) ||
		BANK_AND_PAYMENT_HOSTS.some((pattern) => hostMatches(host, pattern)) ||
		BANKING_LABEL.test(host)
	);
}

/**
 * "Sign in by itself" is never offered on bank, payment and password manager
 * sites. Those always ask.
 */
export function mayAutoSignIn(host: string): boolean {
	return !isBankOrPaymentSite(host);
}

// Web mail and account pages of the big providers. An agent that reads the sign-in
// code from email must never be allowed "always" on the mail site itself.
const EMAIL_ACCOUNT_HOSTS = [
	"mail.google.com",
	"gmail.com",
	"accounts.google.com",
	"outlook.live.com",
	"outlook.office.com",
	"outlook.office365.com",
	"login.live.com",
	"mail.yahoo.com",
	"login.yahoo.com",
	"proton.me",
	"mail.proton.me",
	"account.proton.me",
	"protonmail.com",
	"icloud.com",
	"fastmail.com",
	"mail.zoho.com",
	"mail.aol.com",
	"gmx.com",
	"gmx.net",
	"web.de",
	"tutanota.com",
	"app.tuta.com",
];

export function isEmailAccountHost(host: string): boolean {
	const name = host.toLowerCase();
	return EMAIL_ACCOUNT_HOSTS.some((candidate) => name === candidate || name.endsWith(`.${candidate}`));
}

/**
 * "Always allow reading the sign-in code from email" is never offered on payment
 * and password manager sites (the Chrome mode deny list) or on email accounts.
 * Those always ask.
 */
export function mayAlwaysAllowCode(host: string): boolean {
	return mayAutoSignIn(host) && !isEmailAccountHost(host);
}

/** Two origins are the same only when scheme, host and port all match. */
export function sameOrigin(a: string | undefined | null, b: string | undefined | null): boolean {
	const left = parseSignInOrigin(a);
	const right = parseSignInOrigin(b);
	return left !== null && right !== null && left.origin === right.origin;
}

// Scripts that run in a page frame. None of them ever contains a password.
// They only look, focus a field, or clear what this module itself typed.

/** What the frame offers: password fields, a one-time code field, a captcha, a GET form. */
export const INSPECT_SCRIPT = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled;
  };
  const all = (sel) => Array.from(document.querySelectorAll(sel)).filter(visible);
  const password = all('input[type="password"]');
  const code = all('input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="totp" i], input[name*="2fa" i], input[name="code" i], input[id="code" i], input[name="token" i]');
  const text = all('input:not([type]), input[type="text"], input[type="email"], input[type="tel"]').filter((el) => !code.includes(el));
  const captcha = !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]');
  const form = password[0] && password[0].form;
  const method = form && form.getAttribute('method');
  return JSON.stringify({
    password: password.length,
    code: code.length,
    text: text.length,
    captcha,
    getForm: !!method && method.toLowerCase() === 'get',
  });
})()`;

export type FieldRole = "user" | "password" | "code";

/** Focuses the field for a role and selects what is in it, so typed text replaces it. */
export function focusFieldScript(role: FieldRole): string {
	return `(() => {
  const role = ${JSON.stringify(role)};
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled;
  };
  const all = (sel) => Array.from(document.querySelectorAll(sel)).filter(visible);
  const codeSel = 'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="totp" i], input[name*="2fa" i], input[name="code" i], input[id="code" i], input[name="token" i]';
  let field = null;
  if (role === 'password') field = all('input[type="password"]')[0] || null;
  else if (role === 'code') field = all(codeSel)[0] || null;
  else {
    const password = all('input[type="password"]')[0] || null;
    const candidates = all('input:not([type]), input[type="text"], input[type="email"], input[type="tel"]').filter((el) => !el.matches(codeSel));
    if (password) {
      const before = candidates.filter((el) => el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING);
      field = before[before.length - 1] || null;
    } else field = candidates[0] || null;
  }
  if (!field) return false;
  field.scrollIntoView({ block: 'center' });
  field.focus();
  if (document.activeElement !== field) return false;
  if (typeof field.select === 'function') field.select();
  (window.__aoSignIn = window.__aoSignIn || []).push(field);
  return true;
})()`;
}

/**
 * Submits the form of the field this module just filled, with the form's own
 * submit button (requestSubmit runs the page's validation and submit handlers,
 * which a synthetic Enter does not). Answers "submitted", or "no_form" when the
 * field has no form, so the caller can fall back to Enter. Contains no secret.
 */
export const SUBMIT_SCRIPT = `(() => {
  const fields = window.__aoSignIn || [];
  const field = fields[fields.length - 1];
  if (!field || !field.isConnected) return 'no_form';
  const form = field.form;
  if (!form) return 'no_form';
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.disabled;
  };
  const buttons = Array.from(form.querySelectorAll('button, input[type="submit"], input[type="image"]'))
    .filter((el) => (el.tagName === 'BUTTON' ? (el.getAttribute('type') || 'submit').toLowerCase() === 'submit' : true) && visible(el));
  try {
    if (buttons[0]) form.requestSubmit(buttons[0]);
    else form.requestSubmit();
    return 'submitted';
  } catch (error) {
    return 'no_form';
  }
})()`;

/** Empties the fields this module filled and says whether any of them still holds text. */
export const SCRUB_SCRIPT = `(() => {
  const fields = window.__aoSignIn || [];
  let held = false;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  for (const field of fields) {
    if (!field.isConnected) continue;
    setter.call(field, '');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    if (field.value !== '') held = true;
  }
  for (const field of Array.from(document.querySelectorAll('input[type="password"]'))) {
    if (field.value !== '') held = true;
  }
  window.__aoSignIn = [];
  return held;
})()`;

/** Whether a field this module filled, or any password field, still holds text. */
export const HOLDS_SECRET_SCRIPT = `(() => {
  for (const field of window.__aoSignIn || []) if (field.isConnected && field.value !== '') return true;
  return Array.from(document.querySelectorAll('input[type="password"]')).some((field) => field.value !== '');
})()`;

export type FrameInspection = {
  password: number;
  code: number;
  text: number;
  captcha: boolean;
  getForm: boolean;
};

export function parseInspection(raw: unknown): FrameInspection | null {
	if (typeof raw !== "string") return null;
	try {
		const value = JSON.parse(raw) as Partial<FrameInspection>;
		return {
			password: Number(value.password) || 0,
			code: Number(value.code) || 0,
			text: Number(value.text) || 0,
			captcha: value.captcha === true,
			getForm: value.getForm === true,
		};
	} catch {
		return null;
	}
}
