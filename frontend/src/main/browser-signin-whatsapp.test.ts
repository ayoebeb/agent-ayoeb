// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeRouteFor, parsePairingCode, parsePhone, WHATSAPP_ORIGIN } from "./browser-signin-whatsapp";

// The adapter's page scripts run here in a real DOM engine against made-up pages
// that look like what WhatsApp Web showed on its public sign-in page (a div with
// role=button for "Log in with phone number", one phone input, a Next button, a
// "Log in with QR code" control). What the page shows after the number was sent
// could not be seen without an account, so the code is looked for in two ways.

const scripts = codeRouteFor(WHATSAPP_ORIGIN)!.scripts;
const run = (script: string): unknown => (0, eval)(script);

beforeEach(() => {
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
		x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}),
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	document.body.innerHTML = "";
	delete (window as unknown as { __aoSignIn?: unknown }).__aoSignIn;
});

describe("the WhatsApp adapter", () => {
	it("belongs to the exact origin of WhatsApp Web and to nothing else", () => {
		expect(codeRouteFor("https://web.whatsapp.com/")).not.toBeNull();
		for (const other of ["https://web.whatsapp.com.evil.test/", "http://web.whatsapp.com/", "https://whatsapp.com/", "https://bank.example.test/", "", "javascript:1"]) {
			expect(codeRouteFor(other), other).toBeNull();
		}
	});

	it("finds the page's own link to the phone number route, and presses only that", () => {
		document.body.innerHTML = `<div role="button" id="phone">Log in with phone number</div><button id="dl">Download</button><div role="button" id="qr">Log in with QR code</div>`;
		const pressed: string[] = [];
		for (const id of ["phone", "dl", "qr"]) document.getElementById(id)!.addEventListener("click", () => pressed.push(id));
		expect(run(scripts.offered)).toBe("yes");
		expect(run(scripts.start)).toBe("pressed");
		expect(pressed).toEqual(["phone"]);
	});

	it("also finds it in Dutch, and says no when the page has no such link", () => {
		document.body.innerHTML = `<div role="button">Inloggen met telefoonnummer</div>`;
		expect(run(scripts.offered)).toBe("yes");
		document.body.innerHTML = `<div role="button">Log in with QR code</div><button>Get started</button>`;
		expect(run(scripts.offered)).toBe("no");
		expect(run(scripts.start)).toBe("none");
	});

	it("focuses the one phone input and records it so it is cleaned up afterwards", () => {
		document.body.innerHTML = `<button>Netherlands</button><input type="text" aria-label="Type your phone number to log in to WhatsApp"><button>Next</button>`;
		expect(run(scripts.focusPhone)).toBe("focused");
		expect(document.activeElement?.tagName).toBe("INPUT");
		expect((window as unknown as { __aoSignIn: unknown[] }).__aoSignIn).toHaveLength(1);
		document.body.innerHTML = `<div>no input here</div>`;
		expect(run(scripts.focusPhone)).toBe("none");
	});

	it("presses Next, not the country button", () => {
		document.body.innerHTML = `<button id="country">Netherlands</button><input type="text"><button id="next">Next</button>`;
		const pressed: string[] = [];
		for (const id of ["country", "next"]) document.getElementById(id)!.addEventListener("click", () => pressed.push(id));
		expect(run(scripts.next)).toBe("pressed");
		expect(pressed).toEqual(["next"]);
	});

	it("reads the code from the attribute the page puts on it", () => {
		document.body.innerHTML = `<div data-link-code="ab12-cd34">...</div>`;
		expect(run(scripts.readCode)).toBe("AB12-CD34");
	});

	it("reads the code when every character is its own box", () => {
		document.body.innerHTML = `<div id="c">${[..."AB12CD34"].map((ch) => `<span>${ch}</span>`).join("")}</div>`;
		expect(parsePairingCode(run(scripts.readCode))).toBe("AB12-CD34");
	});

	it("does not take a word of eight letters, a phone number or a short number for a code", () => {
		document.body.innerHTML = `<button>Download</button><h1>Continue</h1><p>31612345</p><span>1234</span>`;
		expect(run(scripts.readCode)).toBeNull();
	});

	it("finds the link back to the QR code", () => {
		document.body.innerHTML = `<div role="button" id="qr">Log in with QR code</div><button>Next</button>`;
		let pressed = false;
		document.getElementById("qr")!.addEventListener("click", () => (pressed = true));
		expect(run(scripts.back)).toBe("pressed");
		expect(pressed).toBe(true);
	});

	it("never carries the phone number or reaches for the network", () => {
		for (const script of Object.values(scripts)) {
			expect(script).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|document\.cookie|\.value\s*=/);
		}
	});
});

describe("what goes onto the card", () => {
	it("shows a code only when it has eight letters or digits", () => {
		expect(parsePairingCode("ABCD1234")).toBe("ABCD-1234");
		expect(parsePairingCode(" abcd-1234 ")).toBe("ABCD-1234");
		for (const bad of ["ABC", "ABCD12345", "ABCD 12 34 5", "<b>ABCD1234</b>", "ABCD_1234", null, undefined, 12345678]) {
			expect(parsePairingCode(bad), String(bad)).toBeUndefined();
		}
	});

	it("takes only a phone number", () => {
		for (const good of ["+31 6 12345678", "0612345678", "(06) 1234-5678", "+1.555.123.4567"]) expect(parsePhone(good), good).toBe(good);
		for (const bad of ["", "abc", "12", "1;alert(1)", "+31 6 12345678 <script>", "1".repeat(25), 31612345678, null]) expect(parsePhone(bad), String(bad)).toBeUndefined();
	});
});
