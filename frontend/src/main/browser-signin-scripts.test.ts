// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	focusFieldScript,
	HOLDS_SECRET_SCRIPT,
	INSPECT_SCRIPT,
	parseInspection,
	SCRUB_SCRIPT,
	SUBMIT_SCRIPT,
} from "./browser-signin-policy";

// The page scripts run here in a real DOM engine, not against a mock: a script
// or a selector that does not parse (an unquoted attribute value may not start
// with a digit) must fail a test, not hide as "no login page" in the app.

const run = (script: string): unknown => (0, eval)(script);
const inspect = () => parseInspection(run(INSPECT_SCRIPT));

beforeEach(() => {
	// jsdom has no layout: give every element a size so "visible" is decided by the scripts.
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
		x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}),
	});
	Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => {
	vi.restoreAllMocks();
	document.body.innerHTML = "";
	delete (window as unknown as { __aoSignIn?: unknown }).__aoSignIn;
});

describe("page scripts", () => {
	it("parse and find a login form", () => {
		document.body.innerHTML = `<form method="post"><input name="user" type="email"><input name="pass" type="password"><button type="submit">Go</button></form>`;
		expect(inspect()).toEqual({ password: 1, code: 0, text: 1, captcha: false, getForm: false });
	});

	it("find a one-time code field, including names that start with a digit", () => {
		for (const field of [`name="2fa"`, `name="totp"`, `id="otp"`, `autocomplete="one-time-code"`, `name="code"`, `name="token"`, `name="user_2fa_code"`]) {
			document.body.innerHTML = `<form><input type="text" ${field}></form>`;
			expect(inspect(), field).toMatchObject({ code: 1, text: 0, password: 0 });
		}
	});

	it("tell a GET form and a captcha", () => {
		document.body.innerHTML = `<form method="GET"><input type="password"></form><div class="g-recaptcha"></div>`;
		expect(inspect()).toMatchObject({ getForm: true, captcha: true });
	});

	it("focus the right field for each role", () => {
		document.body.innerHTML = `<form><input id="u" type="email"><input id="p" type="password"><input id="c" name="2fa"></form>`;
		for (const [role, id] of [["user", "u"], ["password", "p"], ["code", "c"]] as const) {
			expect(run(focusFieldScript(role)), role).toBe(true);
			expect(document.activeElement?.id).toBe(id);
		}
	});

	it("submit with the form's own submit button, and say so when there is no form", () => {
		document.body.innerHTML = `<form id="f"><input id="p" type="password"><button type="button">Cancel</button><button type="submit" id="go">Go</button></form>`;
		const submitted: Array<Element | null> = [];
		document.getElementById("f")!.addEventListener("submit", (event) => {
			event.preventDefault();
			submitted.push((event as SubmitEvent).submitter);
		});
		run(focusFieldScript("password"));
		expect(run(SUBMIT_SCRIPT)).toBe("submitted");
		expect(submitted).toHaveLength(1);
		expect(submitted[0]?.id).toBe("go");

		document.body.innerHTML = `<input id="p" type="password">`;
		delete (window as unknown as { __aoSignIn?: unknown }).__aoSignIn;
		run(focusFieldScript("password"));
		expect(run(SUBMIT_SCRIPT)).toBe("no_form");
	});

	it("submit a form that has no button", () => {
		document.body.innerHTML = `<form id="f"><input id="p" type="password"></form>`;
		let count = 0;
		document.getElementById("f")!.addEventListener("submit", (event) => {
			event.preventDefault();
			count += 1;
		});
		run(focusFieldScript("password"));
		expect(run(SUBMIT_SCRIPT)).toBe("submitted");
		expect(count).toBe(1);
	});

	it("scrub what was typed and report whether anything is left", () => {
		document.body.innerHTML = `<form><input id="p" type="password"></form>`;
		run(focusFieldScript("password"));
		(document.getElementById("p") as HTMLInputElement).value = "made-up-Passw0rd!";
		expect(run(HOLDS_SECRET_SCRIPT)).toBe(true);
		expect(run(SCRUB_SCRIPT)).toBe(false);
		expect(run(HOLDS_SECRET_SCRIPT)).toBe(false);
		expect((document.getElementById("p") as HTMLInputElement).value).toBe("");
	});

	it("never put an attribute value without quotes into a selector", () => {
		const scripts = [INSPECT_SCRIPT, SUBMIT_SCRIPT, SCRUB_SCRIPT, HOLDS_SECRET_SCRIPT, focusFieldScript("user"), focusFieldScript("password"), focusFieldScript("code")];
		for (const script of scripts) {
			for (const match of script.matchAll(/\[[a-zA-Z-]+[*^$~|]?=([^\]]*)\]/g)) {
				expect(match[1]?.startsWith('"') || match[1]?.startsWith("'"), match[0]).toBe(true);
			}
		}
	});
});
