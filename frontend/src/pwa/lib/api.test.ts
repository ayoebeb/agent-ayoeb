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
		expect(describeError(failure)).toContain("Je pc is niet bereikbaar");
	});
});

describe("probePc", () => {
	it("asks a small authenticated route, with the password in the header and never in the address", async () => {
		const send = vi.fn(async () => reply(200, { projects: [] }));
		expect(await probePc("http://pc:3011/", send as unknown as typeof fetch, "secret12")).toBe(true);
		const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("http://pc:3011/api/v1/projects");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret12");
		expect(url).not.toContain("secret12");
		const api = createApi("secret12", { baseUrl: "http://pc:3011", fetch: send as unknown as typeof fetch });
		expect(await api.probe()).toBe(true);
		expect(((send.mock.calls[1] as unknown as [string, RequestInit])[1].headers as Record<string, string>).Authorization).toBe("Bearer secret12");
	});

	it("says offline for a network error or a 5xx, reachable for any other answer", async () => {
		const answer = (status: number) => (async () => reply(status)) as unknown as typeof fetch;
		expect(await probePc("http://pc", answer(503), "x")).toBe(false);
		expect(await probePc("http://pc", answer(500), "x")).toBe(false);
		expect(await probePc("http://pc", (async () => Promise.reject(new TypeError("x"))) as unknown as typeof fetch, "x")).toBe(false);
		for (const status of [200, 403, 404, 429]) expect(await probePc("http://pc", answer(status), "x")).toBe(true);
	});

	it("keeps the normal sign-out when the password is refused", async () => {
		const onUnauthorized = vi.fn();
		const api = createApi("old", { baseUrl: "http://pc", onUnauthorized, fetch: (async () => reply(401, { code: "BAD_PASSWORD", message: "no" })) as unknown as typeof fetch });
		expect(await api.probe()).toBe(true);
		expect(onUnauthorized).toHaveBeenCalledOnce();
	});
});

describe("getBlob", () => {
	const file = (body: string, headers: Record<string, string> = {}) => new Response(body, { status: 200, headers });

	it("asks with the password in the Authorization header and never in the address", async () => {
		const send = vi.fn(async () => file("%PDF", { "Content-Type": "application/pdf; charset=binary" }));
		const api = createApi("secret12", { baseUrl: "http://pc:3011", fetch: send as unknown as typeof fetch });

		const { blob, type } = await api.getBlob("/api/v1/sessions/s1/artifact-files/a%20b.pdf", { side: "after" });

		const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("http://pc:3011/api/v1/sessions/s1/artifact-files/a%20b.pdf?side=after");
		expect(url).not.toContain("secret12");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret12");
		expect(init.cache).toBe("no-store");
		expect(type).toBe("application/pdf");
		expect(blob.size).toBe(4);
	});

	it("refuses a file over the limit before reading it, and one that grew past it", async () => {
		const announced = createApi("x", { baseUrl: "http://pc", fetch: (async () => file("abc", { "Content-Length": "5000000" })) as unknown as typeof fetch });
		await expect(announced.getBlob("/f", undefined, 1000)).rejects.toMatchObject({ status: 413, code: "FILE_TOO_LARGE" });
		const grown = createApi("x", { baseUrl: "http://pc", fetch: (async () => file("x".repeat(2000))) as unknown as typeof fetch });
		await expect(grown.getBlob("/f", undefined, 1000)).rejects.toMatchObject({ status: 413 });
	});

	it("turns the daemon's answers into errors, and a dead PC into an offline error", async () => {
		const gone = createApi("x", { baseUrl: "http://pc", fetch: (async () => reply(404, { code: "ARTIFACT_FILE_NOT_FOUND", message: "no such file" })) as unknown as typeof fetch });
		await expect(gone.getBlob("/f")).rejects.toMatchObject({ status: 404, code: "ARTIFACT_FILE_NOT_FOUND" });
		const offline = createApi("x", { baseUrl: "http://pc", fetch: (async () => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch });
		await expect(offline.getBlob("/f")).rejects.toMatchObject({ status: 0 });
		const onUnauthorized = vi.fn();
		const refused = createApi("x", { baseUrl: "http://pc", onUnauthorized, fetch: (async () => reply(401, { code: "BAD_PASSWORD", message: "no" })) as unknown as typeof fetch });
		await expect(refused.getBlob("/f")).rejects.toMatchObject({ status: 401 });
		expect(onUnauthorized).toHaveBeenCalledOnce();
	});
});

describe("describeError", () => {
	it("never shows a status code for the known cases", () => {
		expect(describeError(new ApiError(401, undefined, "x"))).toMatch(/wachtwoord/);
		expect(describeError(new ApiError(429, undefined, "x"))).toMatch(/Wacht een minuut/);
		expect(describeError(new ApiError(500, undefined, "boom"))).toBe("boom");
		expect(describeError("odd")).toBe("Er ging iets mis");
	});
});
