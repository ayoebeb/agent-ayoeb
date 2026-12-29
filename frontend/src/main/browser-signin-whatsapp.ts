// The one site-specific part of the QR sign-in: WhatsApp Web can also link a phone
// with a phone number. The page then shows an 8-character code that the owner types
// into WhatsApp on the phone, so the owner needs nothing but their phone.
//
// There is no general, reliable way to do this: every site has its own flow, so this
// is a small adapter for one site. It only clicks the page's own controls and reads
// the code the page shows. When the page looks different (a changed layout, another
// language), a step answers "none" and the card falls back to "Open browser".
//
// What was seen on the public sign-in page of WhatsApp Web (no account, nothing typed,
// December 2026): the QR code is a canvas inside a div[data-ref] with
// data-testid="link-device-qr-code"; below it a control "Log in with phone number"
// (a div with role=button); after pressing it a country button, one phone number
// input, a "Next" button and a control "Log in with QR code". What the code page looks
// like after the number was sent could not be seen without an account, so the code is
// looked for in more than one way and the tests use a made-up page.
import { parseSignInOrigin } from "./browser-signin-policy";

export const WHATSAPP_ORIGIN = "https://web.whatsapp.com";

/** The phone number the owner types on the card: digits, spaces and the usual separators. */
export const PHONE_PATTERN = /^[+(]?[0-9][0-9 ()\-.]{5,19}$/;

/** WhatsApp pairing codes are 8 letters and digits, shown as ABCD-1234 or ABCD1234. */
export const PAIRING_CODE_PATTERN = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;

export type CodeRouteAdapter = {
	id: string;
	/** Scripts for one frame. Each is a self-contained expression. */
	scripts: {
		/** "yes" when the page offers the phone number route, otherwise "no". */
		offered: string;
		/** Presses the page's own "log in with phone number" control. "pressed" or "none". */
		start: string;
		/** Focuses the phone number input and records it for clean-up. "focused" or "none". */
		focusPhone: string;
		/** Presses the page's own "Next" button. "pressed" or "none". */
		next: string;
		/** The code the page shows, or null. */
		readCode: string;
		/** Presses the page's own "log in with QR code" control. "pressed" or "none". */
		back: string;
		/**
		 * "yes" while the page still shows a login screen: the "log in with phone number" control, the
		 * phone number field or the "log in with QR code" control. "no" when none of them is there any
		 * more, as when the page went on to the chats after the code was typed on the phone.
		 */
		loginScreen: string;
	};
};

// The words of the page's own controls, in the languages WhatsApp Web is shown in.
const PHONE_WORDS = "phone number|telefoonnummer|telefonnummer|numéro de téléphone|número de teléfono|número de telefone|numero di telefono|номер телефона|номером телефона|電話番号|전화번호|手机号|電話號碼";
const QR_WORDS = "qr";
const NEXT_WORDS = "next|volgende|weiter|suivant|siguiente|seguinte|avanti|далее|次へ|다음|下一步|下一步";

const CONTROLS = `
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ checkVisibilityCSS: true })); };
  const label = (el) => ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).replace(/\\s+/g, ' ').trim();
  const controls = () => Array.from(document.querySelectorAll('[role="button"], button, a')).filter(visible);
  const find = (words, exclude) => controls().find((el) => {
    const text = label(el);
    return text.length < 80 && new RegExp(words, 'i').test(text) && !(exclude && new RegExp(exclude, 'i').test(text));
  });
`;

const WHATSAPP: CodeRouteAdapter = {
	id: "whatsapp",
	scripts: {
		offered: `(() => { ${CONTROLS} return find(${JSON.stringify(PHONE_WORDS)}, ${JSON.stringify(QR_WORDS)}) ? 'yes' : 'no'; })()`,
		start: `(() => { ${CONTROLS} const el = find(${JSON.stringify(PHONE_WORDS)}, ${JSON.stringify(QR_WORDS)}); if (!el) return 'none'; el.click(); return 'pressed'; })()`,
		focusPhone: `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.disabled; };
  const inputs = Array.from(document.querySelectorAll('input')).filter((el) => visible(el) && ['text', 'tel', 'number', ''].includes((el.getAttribute('type') || '').toLowerCase()));
  const field = inputs[0];
  if (!field) return 'none';
  field.focus();
  if (document.activeElement !== field) return 'none';
  if (typeof field.select === 'function') field.select();
  (window.__aoSignIn = window.__aoSignIn || []).push(field);
  return 'focused';
})()`,
		next: `(() => { ${CONTROLS}
  const buttons = Array.from(document.querySelectorAll('button')).filter(visible);
  const el = find(${JSON.stringify(NEXT_WORDS)}) || buttons[buttons.length - 1];
  if (!el) return 'none';
  el.click();
  return 'pressed';
})()`,
		readCode: `(() => {
  const clean = (text) => String(text || '').replace(/\\s+/g, '').toUpperCase();
  const ok = (text) => /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/.test(text);
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ checkVisibilityCSS: true })); };
  // 1. The attribute the page puts on the code.
  for (const el of document.querySelectorAll('[data-link-code]')) {
    const value = clean(el.getAttribute('data-link-code'));
    if (ok(value)) return value;
  }
  // 2. A visible element whose text, with the spaces left out, is exactly the code, often one box per character.
  for (const el of document.querySelectorAll('div, span, p, strong, code')) {
    if (el.childElementCount > 10 || !visible(el)) continue;
    const value = clean(el.textContent);
    if (value.length < 8 || value.length > 9 || !ok(value)) continue;
    // A word of eight letters (a button, a heading) or a number is not a code: a code mixes letters with digits or a hyphen.
    if (/[A-Z]/.test(value) && (/\\d/.test(value) || value.includes('-'))) return value;
  }
  return null;
})()`,
		back: `(() => { ${CONTROLS} const el = find(${JSON.stringify(QR_WORDS)}); if (!el) return 'none'; el.click(); return 'pressed'; })()`,
		loginScreen: `(() => { ${CONTROLS}
  if (find(${JSON.stringify(PHONE_WORDS)}) || find(${JSON.stringify(QR_WORDS)})) return 'yes';
  const field = Array.from(document.querySelectorAll('input')).find((el) => visible(el) && ['text', 'tel', 'number', ''].includes((el.getAttribute('type') || '').toLowerCase()));
  return field ? 'yes' : 'no';
})()`,
	},
};

/** The adapter for a site, only for its exact origin. */
export function codeRouteFor(origin: string): CodeRouteAdapter | null {
	const parsed = parseSignInOrigin(origin);
	return parsed?.origin === WHATSAPP_ORIGIN ? WHATSAPP : null;
}

/** What the card may show as the code: 8 letters and digits, in the page's own grouping. */
export function parsePairingCode(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const value = raw.replace(/\s+/g, "").toUpperCase();
	return PAIRING_CODE_PATTERN.test(value) ? (value.includes("-") ? value : `${value.slice(0, 4)}-${value.slice(4)}`) : undefined;
}

/** Digits and the usual separators only: the number goes into a page field and nowhere else. */
export function parsePhone(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const value = raw.trim();
	return PHONE_PATTERN.test(value) ? value : undefined;
}
