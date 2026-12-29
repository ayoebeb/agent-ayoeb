import { describe, expect, it, vi } from "vitest";
import type { BrowserLoginStore } from "./browser-login-store";
import type { BrowserSignIn } from "./browser-signin";
import { isOwnerSender, parseSignInAnswer, registerBrowserSignInIpc } from "./browser-signin-ipc";

const ORIGIN = "http://127.0.0.1:5173";
const mainFrame = { url: `${ORIGIN}/index.html` };
const shell = { id: 7, mainFrame } as never;

const event = (overrides: { sender?: { id: number }; senderFrame?: unknown } = {}) =>
	({ sender: { id: 7 }, senderFrame: mainFrame, ...overrides }) as never;

describe("isOwnerSender", () => {
	it("accepts Ayo's own window, top frame, own origin", () => {
		expect(isOwnerSender(event(), shell, ORIGIN)).toBe(true);
	});

	it("rejects a page in the Browser panel (another web contents)", () => {
		expect(isOwnerSender(event({ sender: { id: 9 } }), shell, ORIGIN)).toBe(false);
	});

	it("rejects an embedded frame of the shell", () => {
		expect(isOwnerSender(event({ senderFrame: { url: `${ORIGIN}/frame` } }), shell, ORIGIN)).toBe(false);
	});

	it("rejects the shell's top frame once it shows another origin", () => {
		const moved = { url: "https://evil.example.test/" };
		expect(isOwnerSender(event({ senderFrame: moved }), { id: 7, mainFrame: moved } as never, ORIGIN)).toBe(false);
	});

	it("rejects a missing shell, a missing frame and an unparsable url", () => {
		expect(isOwnerSender(event(), null, ORIGIN)).toBe(false);
		expect(isOwnerSender(event({ senderFrame: null }), shell, ORIGIN)).toBe(false);
		const odd = { url: "not a url" };
		expect(isOwnerSender(event({ senderFrame: odd }), { id: 7, mainFrame: odd } as never, ORIGIN)).toBe(false);
	});
});

describe("parseSignInAnswer", () => {
	it("keeps only known, well-formed answers", () => {
		expect(parseSignInAnswer(null)).toBeNull();
		expect(parseSignInAnswer({ id: "bad id!", action: "decline" })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "approve" })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "code", code: "" })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "decline" })).toEqual({ id: "c1", action: "decline" });
		expect(parseSignInAnswer({ id: "c1", action: "code", code: "123456" })).toEqual({ id: "c1", action: "code", code: "123456" });
		expect(parseSignInAnswer({ id: "c1", action: "code-allow", always: true })).toEqual({ id: "c1", action: "code-allow", always: true });
		expect(parseSignInAnswer({ id: "c1", action: "code-allow", always: "yes" })).toEqual({ id: "c1", action: "code-allow", always: false });
		for (const action of ["use-qr", "use-password", "qr-refresh", "qr-use-code", "qr-scan", "choose-profile"]) {
			expect(parseSignInAnswer({ id: "c1", action, extra: "dropped" })).toEqual({ id: "c1", action });
		}
		expect(parseSignInAnswer({ id: "c1", action: "qr-phone", phone: "+31 6 12345678" })).toEqual({ id: "c1", action: "qr-phone", phone: "+31 6 12345678" });
		expect(parseSignInAnswer({ id: "c1", action: "qr-phone", phone: "" })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "qr-phone", phone: "1".repeat(40) })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "qr-phone", phone: 31612345678 })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "qr-phone" })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "code-self", always: true })).toEqual({ id: "c1", action: "code-self" });
	});

	it("narrows a submit and drops extra fields", () => {
		expect(
			parseSignInAnswer({ id: "c1", action: "submit", account: "ann", password: "made-up", save: true, auto: "yes", extra: 1 }),
		).toEqual({ id: "c1", action: "submit", account: "ann", password: "made-up", save: true, auto: false });
		expect(parseSignInAnswer({ id: "c1", action: "submit", loginId: "../x" })).toBeNull();
		expect(parseSignInAnswer({ id: "c1", action: "submit", password: "x".repeat(2000) })).toMatchObject({ action: "submit" });
		expect(parseSignInAnswer({ id: "c1", action: "submit", password: "x".repeat(2000) })).not.toHaveProperty("password");
	});
});

describe("registerBrowserSignInIpc", () => {
	function setup() {
		const handlers = new Map<string, (event: never, input?: unknown) => unknown>();
		const signIn = {
			state: vi.fn(() => ({ cards: [], notices: [] })),
			answer: vi.fn(async () => true),
			dismissNotice: vi.fn(),
			forgetProject: vi.fn(),
		} as unknown as BrowserSignIn;
		const store = {
			available: () => true,
			list: vi.fn(() => [{ id: "l1", origin: "https://login.example.test", host: "login.example.test", account: "ann", autoProjects: [] }]),
			update: vi.fn(),
			remove: vi.fn(),
			listCodeEmail: vi.fn(() => [{ origin: "https://login.example.test", host: "login.example.test", lookalike: false, projectId: "p1", projectName: "Demo" }]),
			removeCodeEmail: vi.fn(),
		} as unknown as BrowserLoginStore;
		registerBrowserSignInIpc({
			ipcMain: { handle: (channel, handler) => void handlers.set(channel, handler as never) },
			getShell: () => shell,
			rendererOrigin: ORIGIN,
			signIn,
			store,
		});
		return { handlers, signIn, store };
	}

	it("registers every channel and refuses all of them for a page", async () => {
		const { handlers, signIn, store } = setup();
		expect([...handlers.keys()].sort()).toEqual(
			[
				"browser:signin:answer",
				"browser:signin:codePermissions:remove",
				"browser:signin:dismissNotice",
				"browser:signin:forgetProject",
				"browser:signin:logins:list",
				"browser:signin:logins:remove",
				"browser:signin:logins:update",
				"browser:signin:state",
			].sort(),
		);
		const page = event({ sender: { id: 9 } });
		for (const handler of handlers.values()) {
			await expect(Promise.resolve().then(() => handler(page, { id: "c1", action: "decline" }))).rejects.toThrow("Not allowed.");
		}
		expect(signIn.answer).not.toHaveBeenCalled();
		expect(store.remove).not.toHaveBeenCalled();
		expect(store.update).not.toHaveBeenCalled();
	});

	it("passes a valid answer from the owner on and returns the state without the answer", async () => {
		const { handlers, signIn } = setup();
		const result = await handlers.get("browser:signin:answer")!(event(), { id: "c1", action: "submit", account: "ann", password: "made-up", save: true });
		expect(signIn.answer).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(result)).not.toContain("made-up");
		expect(result).toMatchObject({ accepted: true });
	});

	it("tells the card when the main process did not take the answer", async () => {
		const { handlers, signIn } = setup();
		vi.mocked(signIn.answer).mockResolvedValueOnce(false);
		const result = await handlers.get("browser:signin:answer")!(event(), { id: "c1", action: "submit", account: "ann", password: "made-up", save: true });
		expect(result).toMatchObject({ accepted: false });
		expect(JSON.stringify(result)).not.toContain("made-up");
	});

	it("ignores an answer that does not parse", async () => {
		const { handlers, signIn } = setup();
		await handlers.get("browser:signin:answer")!(event(), { nope: true });
		expect(signIn.answer).not.toHaveBeenCalled();
	});

	it("lists saved logins without any password and applies changes", async () => {
		const { handlers, store } = setup();
		const listed = handlers.get("browser:signin:logins:list")!(event()) as { protected: boolean; logins: unknown[]; codePermissions: unknown[] };
		expect(listed.protected).toBe(true);
		expect(JSON.stringify(listed)).not.toMatch(/password/i);
		handlers.get("browser:signin:logins:update")!(event(), { id: "l1", account: "ann2", removeAutoProjectIds: ["p1", 3] });
		expect(store.update).toHaveBeenCalledWith({ id: "l1", account: "ann2", removeAutoProjectIds: ["p1"] });
		expect(() => handlers.get("browser:signin:logins:update")!(event(), { id: "../x" })).toThrow("Unknown login.");
		expect(listed.codePermissions).toHaveLength(1);
		handlers.get("browser:signin:codePermissions:remove")!(event(), { origin: "https://login.example.test", projectId: "p1" });
		expect(store.removeCodeEmail).toHaveBeenCalledWith("https://login.example.test", "p1");
		expect(() => handlers.get("browser:signin:codePermissions:remove")!(event(), { origin: 3 })).toThrow("Unknown permission.");
		handlers.get("browser:signin:logins:remove")!(event(), "l1");
		expect(store.remove).toHaveBeenCalledWith("l1");
	});

	it("forgets a project only for the owner", () => {
		const { handlers, signIn } = setup();
		handlers.get("browser:signin:forgetProject")!(event(), "p1");
		expect(signIn.forgetProject).toHaveBeenCalledWith("p1");
	});
});
