import { describe, expect, it } from "vitest";
import { dataUrlToBase64 } from "./images";
import { forgetPassword, readPassword, savePassword } from "./password";
import { ago } from "./time";

function fakeStorage(): Storage {
	const data = new Map<string, string>();
	return {
		getItem: (key) => data.get(key) ?? null,
		setItem: (key, value) => void data.set(key, value),
		removeItem: (key) => void data.delete(key),
		clear: () => data.clear(),
		key: () => null,
		length: 0,
	};
}

describe("password storage", () => {
	it("keeps the password on the phone until it is forgotten", () => {
		const storage = fakeStorage();
		expect(readPassword(storage)).toBe("");
		expect(savePassword("abcd1234", storage)).toBe(true);
		expect(readPassword(storage)).toBe("abcd1234");
		forgetPassword(storage);
		expect(readPassword(storage)).toBe("");
	});

	it("survives storage that throws", () => {
		const broken = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
			removeItem: () => {
				throw new Error("blocked");
			},
		};
		expect(readPassword(broken)).toBe("");
		expect(savePassword("x", broken)).toBe(false);
		expect(() => forgetPassword(broken)).not.toThrow();
	});
});

describe("ago", () => {
	const now = Date.parse("2026-12-22T12:00:00Z");
	it("is short", () => {
		expect(ago("2026-12-22T11:59:50Z", now)).toBe("nu");
		expect(ago("2026-12-22T11:55:00Z", now)).toBe("5 min");
		expect(ago("2026-12-22T09:00:00Z", now)).toBe("3 u");
		expect(ago("2026-12-19T12:00:00Z", now)).toBe("3 d");
		expect(ago(undefined, now)).toBe("");
		expect(ago("nonsense", now)).toBe("");
	});
});

describe("dataUrlToBase64", () => {
	it("drops the data: prefix", () => {
		expect(dataUrlToBase64("data:image/png;base64,AAAA")).toBe("AAAA");
		expect(dataUrlToBase64("AAAA")).toBe("AAAA");
	});
});
