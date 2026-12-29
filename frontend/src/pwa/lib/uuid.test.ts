import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "./uuid";

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => vi.unstubAllGlobals());

describe("newId", () => {
	it("geeft een v4-id, met crypto.randomUUID", () => {
		vi.stubGlobal("crypto", { randomUUID: () => "11111111-1111-4111-8111-111111111111" });
		expect(newId()).toBe("11111111-1111-4111-8111-111111111111");
	});

	it("geeft een v4-id zonder randomUUID, en zonder crypto helemaal", () => {
		vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(200) });
		expect(newId()).toMatch(V4);
		vi.stubGlobal("crypto", undefined);
		expect(newId()).toMatch(V4);
	});
});
