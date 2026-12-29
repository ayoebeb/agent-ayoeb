import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserLoginStore, LoginStoreUnavailableError } from "./browser-login-store";
import type { PasswordCipher } from "./remotes-store";

// A reversible stand-in for the system's protected storage. It is not secret:
// the test only needs to see that the file holds what the cipher returned.
const cipher: PasswordCipher = {
	encrypt: (plain) => `sealed:${Buffer.from(plain, "utf8").reverse().toString("base64")}`,
	decrypt: (sealed) => Buffer.from(sealed.replace(/^sealed:/, ""), "base64").reverse().toString("utf8"),
};

const SECRET = "made-up-Passw0rd!";
let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(path.join(os.tmpdir(), "ao-login-store-"));
	file = path.join(dir, "electron", "browser-logins.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("saved logins", () => {
	it("keeps the password encrypted on disk and never lists it", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const saved = store.save({ origin: "https://example.test", account: "ann@example.test", password: SECRET });
		const raw = readFileSync(file, "utf8");
		expect(raw).not.toContain(SECRET);
		expect(raw).toContain("sealed:");
		expect(JSON.stringify(store.list())).not.toContain(SECRET);
		expect(JSON.stringify(saved)).not.toContain(SECRET);
		expect(store.reveal(saved.id, "https://example.test")).toBe(SECRET);
	});

	it("saves nothing, and writes no file, when protected storage is unavailable", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => null });
		expect(store.available()).toBe(false);
		expect(() => store.save({ origin: "https://example.test", account: "ann", password: SECRET })).toThrow(LoginStoreUnavailableError);
		expect(() => readFileSync(file, "utf8")).toThrow();
		expect(readdirSync(dir)).toEqual([]);
	});

	it("never reveals a password for another origin, or when the cipher is gone", () => {
		let available = true;
		const store = createBrowserLoginStore({ filePath: file, cipher: () => (available ? cipher : null) });
		const saved = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		expect(store.reveal(saved.id, "https://example.test:8443")).toBeNull();
		expect(store.reveal(saved.id, "https://www.example.test")).toBeNull();
		expect(store.reveal(saved.id, "http://localhost")).toBeNull();
		available = false;
		expect(store.reveal(saved.id, "https://example.test")).toBeNull();
	});

	it("offers a login only on its exact origin", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		expect(store.forOrigin("https://example.test")).toHaveLength(1);
		expect(store.forOrigin("https://example.test:444")).toHaveLength(0);
		expect(store.forOrigin("https://sub.example.test")).toHaveLength(0);
		expect(store.forOrigin("http://example.test")).toHaveLength(0);
	});

	it("replaces the password of the same origin and account instead of adding another", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const first = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		const second = store.save({ origin: "https://example.test", account: "ann", password: "another-made-up-one" });
		expect(second.id).toBe(first.id);
		expect(store.list()).toHaveLength(1);
		expect(store.reveal(first.id, "https://example.test")).toBe("another-made-up-one");
	});

	it("writes atomically and leaves no temporary file", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		store.save({ origin: "https://other.test", account: "bob", password: SECRET });
		expect(readdirSync(path.dirname(file))).toEqual(["browser-logins.json"]);
	});

	it("ignores a damaged file instead of failing", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		writeFileSync(file, "{not json");
		expect(store.list()).toEqual([]);
	});

	it("drops stored rows with an origin it would never use", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		parsed.logins.push({ ...parsed.logins[0], id: "x", origin: "http://example.test" });
		writeFileSync(file, JSON.stringify(parsed));
		expect(store.list().map((login) => login.origin)).toEqual(["https://example.test"]);
	});

	it("refuses to save for an address that cannot hold a login", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		expect(() => store.save({ origin: "http://example.test", account: "ann", password: SECRET })).toThrow();
		expect(() => store.save({ origin: "https://example.test", account: "", password: SECRET })).toThrow();
		expect(() => store.save({ origin: "https://example.test", account: "ann", password: "" })).toThrow();
	});
});

describe("the sign-in code from email permission", () => {
	const origin = "https://example.test";
	it("is per exact origin and project, off by default, and holds nothing secret", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		expect(store.codeEmailAllowed(origin, "p1")).toBe(false);
		store.allowCodeEmail(origin, { id: "p1", name: "Demo" });
		expect(store.codeEmailAllowed(origin, "p1")).toBe(true);
		expect(store.codeEmailAllowed(origin, "p2")).toBe(false);
		expect(store.codeEmailAllowed("https://other.example.test", "p1")).toBe(false);
		expect(store.codeEmailAllowed("http://example.test", "p1")).toBe(false);
		expect(store.listCodeEmail()).toMatchObject([{ origin, host: "example.test", projectId: "p1", projectName: "Demo" }]);
	});

	it("works without protected storage, because it keeps no secret", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => null });
		store.allowCodeEmail(origin, { id: "p1", name: "Demo" });
		expect(store.codeEmailAllowed(origin, "p1")).toBe(true);
	});

	it("is kept next to the logins, listed once, and removable", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.save({ origin, account: "ann", password: SECRET });
		store.allowCodeEmail(origin, { id: "p1", name: "Demo" });
		store.allowCodeEmail(origin, { id: "p1", name: "Demo" });
		expect(store.listCodeEmail()).toHaveLength(1);
		const reopened = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		expect(reopened.codeEmailAllowed(origin, "p1")).toBe(true);
		expect(reopened.list()).toHaveLength(1);
		reopened.removeCodeEmail(origin, "p1");
		expect(reopened.codeEmailAllowed(origin, "p1")).toBe(false);
		expect(reopened.list()).toHaveLength(1);
		expect(readFileSync(file, "utf8")).not.toContain("Demo");
	});

	it("goes away at once when the project is forgotten", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.allowCodeEmail(origin, { id: "p1", name: "Demo" });
		store.allowCodeEmail(origin, { id: "p2", name: "Other" });
		store.forgetProject("p1");
		expect(store.codeEmailAllowed(origin, "p1")).toBe(false);
		expect(store.codeEmailAllowed(origin, "p2")).toBe(true);
		expect(readFileSync(file, "utf8")).not.toContain("Demo");
	});

	it("refuses an origin that could never hold a login", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		store.allowCodeEmail("javascript:alert(1)", { id: "p1", name: "Demo" });
		store.allowCodeEmail("http://example.test", { id: "p1", name: "Demo" });
		expect(store.listCodeEmail()).toEqual([]);
	});
});

describe("sign in by itself permission", () => {
	it("is per login and per project, and off by default", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const login = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		expect(store.autoAllowed(login.id, "p1")).toBe(false);
		store.allowAuto(login.id, { id: "p1", name: "Demo" });
		expect(store.autoAllowed(login.id, "p1")).toBe(true);
		expect(store.autoAllowed(login.id, "p2")).toBe(false);
		expect(store.autoAllowed(login.id, undefined)).toBe(false);
		expect(store.list()[0]?.autoProjects).toEqual([{ id: "p1", name: "Demo" }]);
	});

	it("goes away at once when the project is forgotten", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const login = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		store.allowAuto(login.id, { id: "p1", name: "Demo" });
		store.allowAuto(login.id, { id: "p2", name: "Other" });
		store.forgetProject("p1");
		expect(store.autoAllowed(login.id, "p1")).toBe(false);
		expect(store.autoAllowed(login.id, "p2")).toBe(true);
		expect(readFileSync(file, "utf8")).not.toContain("Demo");
	});

	it("goes away with the login", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const login = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		store.allowAuto(login.id, { id: "p1" });
		store.remove(login.id);
		expect(store.list()).toEqual([]);
		expect(store.autoAllowed(login.id, "p1")).toBe(false);
		expect(store.reveal(login.id, "https://example.test")).toBeNull();
	});

	it("can be switched off per project from settings, and suspended after a wrong password", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const login = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		store.allowAuto(login.id, { id: "p1" });
		store.allowAuto(login.id, { id: "p2" });
		store.update({ id: login.id, removeAutoProjectIds: ["p1"] });
		expect(store.autoAllowed(login.id, "p1")).toBe(false);
		expect(store.autoAllowed(login.id, "p2")).toBe(true);
		store.suspendAuto(login.id);
		expect(store.autoAllowed(login.id, "p2")).toBe(false);
	});

	it("lets settings rename and replace a password without ever returning it", () => {
		const store = createBrowserLoginStore({ filePath: file, cipher: () => cipher });
		const login = store.save({ origin: "https://example.test", account: "ann", password: SECRET });
		const changed = store.update({ id: login.id, account: "ann2", password: "a-new-made-up-one" });
		expect(changed.account).toBe("ann2");
		expect(JSON.stringify(changed)).not.toContain("a-new-made-up-one");
		expect(store.reveal(login.id, "https://example.test")).toBe("a-new-made-up-one");
		expect(() => store.update({ id: "missing", account: "x" })).toThrow();
	});
});
