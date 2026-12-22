import { describe, expect, it, vi } from "vitest";
import { ApiError, apiBaseUrl, createApi, describeError, probePc } from "./api";

function reply(status: number, body?: unknown): Response {
	return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("apiBaseUrl", () => {
	it("is the origin the app was loaded from", () => {
		expect(apiBaseUrl({ origin: "http://192.168.1.10:3011", pathname: "/m/" })).toBe("http://192.168.1.10:3011");
		expect(apiBaseUrl({ origin: "http://192.168.1.10:3011", pathname: "/m" })).toBe("http://192.168.1.10:3011");
	});

	it("keeps a prefix added by a reverse proxy", () => {
		expect(apiBaseUrl({ origin: "https://pc.tailnet.ts.net", pathname: "/ayo/m/index.html" })).toBe("https://pc.tailnet.ts.net/ayo");
	});
});

describe("createApi", () => {
	it("sends the password as a Bearer token with a query and a JSON body", async () => {
		const send = vi.fn(async () => reply(200, { ok: true }));
		const api = createApi("secret12", { baseUrl: "http://pc:3011/", fetch: send as unknown as typeof fetch });

		await api.get("/api/v1/sessions", { active: true, kind: "worker", skipped: undefined });
		await api.post("/api/v1/x", { a: 1 }, { "X-AO-Attachment-Upload": "1" });

		const [getUrl, getInit] = send.mock.calls[0] as unknown as [string, RequestInit];
		expect(getUrl).toBe("http://pc:3011/api/v1/sessions?active=true&kind=worker");
		expect(getInit.method).toBe("GET");
		expect((getInit.headers as Record<string, string>).Authorization).toBe("Bearer secret12");
		const [, postInit] = send.mock.calls[1] as unknown as [string, RequestInit];
		expect(postInit.body).toBe('{"a":1}');
		expect((postInit.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
		expect((postInit.headers as Record<string, string>)["X-AO-Attachment-Upload"]).toBe("1");
	});

	it("reports a refused password and tells the app to ask again", async () => {
		const onUnauthorized = vi.fn();
		const api = createApi("old", {
			baseUrl: "http://pc",
			fetch: (async () => reply(401, { code: "BAD_PASSWORD", message: "missing or invalid connection password" })) as unknown as typeof fetch,
			onUnauthorized,
		});
		const failure = await api.get("/api/v1/stand").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ApiError);
		expect((failure as ApiError).isUnauthorized).toBe(true);
		expect((failure as ApiError).code).toBe("BAD_PASSWORD");
		expect(onUnauthorized).toHaveBeenCalledOnce();
	});

	it("reads the daemon's error envelope and a lockout", async () => {
		const api = createApi("x", {
			baseUrl: "http://pc",
			fetch: (async () => reply(429, { error: { code: "LOCKED_OUT", message: "try again shortly" } })) as unknown as typeof fetch,
		});
		const failure = (await api.get("/api/v1/stand").catch((error: unknown) => error)) as ApiError;
		expect(failure.isLockedOut).toBe(true);
		expect(failure.message).toBe("try again shortly");
	});

	it("turns a failed connection into an offline error", async () => {
		const api = createApi("x", { baseUrl: "http://pc", fetch: (async () => Promise.reject(new TypeError("Load failed"))) as unknown as typeof fetch });
		const failure = (await api.get("/api/v1/stand").catch((error: unknown) => error)) as ApiError;
		expect(failure.isOffline).toBe(true);
		expect(describeError(failure)).toContain("Cannot reach your PC");
	});
});

describe("probePc", () => {
	it("asks the one route that needs no password", async () => {
		const send = vi.fn(async () => reply(200, { hostId: "h_1" }));
		expect(await probePc("http://pc:3011/", send as unknown as typeof fetch)).toBe(true);
		expect((send.mock.calls[0] as unknown[])[0]).toBe("http://pc:3011/api/v1/identity");
		expect(await probePc("http://pc", (async () => reply(503)) as unknown as typeof fetch)).toBe(false);
		expect(await probePc("http://pc", (async () => Promise.reject(new TypeError("x"))) as unknown as typeof fetch)).toBe(false);
	});
});

describe("describeError", () => {
	it("never shows a status code for the known cases", () => {
		expect(describeError(new ApiError(401, undefined, "x"))).toMatch(/password/);
		expect(describeError(new ApiError(429, undefined, "x"))).toMatch(/Wait a minute/);
		expect(describeError(new ApiError(500, undefined, "boom"))).toBe("boom");
		expect(describeError("odd")).toBe("Something went wrong");
	});
});
