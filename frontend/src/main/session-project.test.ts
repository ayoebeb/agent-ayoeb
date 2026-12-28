import { describe, expect, it, vi } from "vitest";
import { lookupSessionProject } from "./session-project";

type Routes = Record<string, { ok?: boolean; body: unknown } | "throw">;

function fetchFor(routes: Routes) {
	return vi.fn(async (url: string) => {
		const route = routes[new URL(url).pathname];
		if (!route || route === "throw") throw new Error("connection refused");
		return { ok: route.ok ?? true, json: async () => route.body };
	});
}

describe("lookupSessionProject", () => {
	it("reads the project id from the session and the name from the project", async () => {
		const fetchImpl = fetchFor({
			"/api/v1/sessions/s%201": { body: { projectId: "p1" } },
			"/api/v1/projects/p1": { body: { name: " Alpha " } },
		});
		await expect(lookupSessionProject(3071, "s 1", fetchImpl)).resolves.toEqual({ id: "p1", name: "Alpha" });
		expect(fetchImpl.mock.calls[0]?.[0]).toBe("http://127.0.0.1:3071/api/v1/sessions/s%201");
	});

	it("accepts nested session and project objects", async () => {
		const fetchImpl = fetchFor({
			"/api/v1/sessions/s": { body: { session: { projectId: "p2" } } },
			"/api/v1/projects/p2": { body: { project: { name: "Beta" } } },
		});
		await expect(lookupSessionProject(1, "s", fetchImpl)).resolves.toEqual({ id: "p2", name: "Beta" });
	});

	it("falls back to the project id when the project has no name", async () => {
		const fetchImpl = fetchFor({
			"/api/v1/sessions/s": { body: { projectId: "p3" } },
			"/api/v1/projects/p3": { body: {} },
		});
		await expect(lookupSessionProject(1, "s", fetchImpl)).resolves.toEqual({ id: "p3", name: "p3" });
	});

	it("says null for a session without a project, and undefined when it cannot find out", async () => {
		await expect(lookupSessionProject(1, "s", fetchFor({ "/api/v1/sessions/s": { body: {} } }))).resolves.toBeNull();
		await expect(lookupSessionProject(1, "s", fetchFor({ "/api/v1/sessions/s": { ok: false, body: { projectId: "p" } } }))).resolves.toBeUndefined();
		await expect(lookupSessionProject(1, "s", fetchFor({ "/api/v1/sessions/s": "throw" }))).resolves.toBeUndefined();
		// The project is known by id, but its name could not be read.
		await expect(lookupSessionProject(1, "s", fetchFor({
			"/api/v1/sessions/s": { body: { projectId: "p3" } },
			"/api/v1/projects/p3": "throw",
		}))).resolves.toBeUndefined();
	});

	it("gives up when the daemon does not answer in time", async () => {
		const fetchImpl = vi.fn((_url: string, init?: { signal?: AbortSignal }) =>
			new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
		await expect(lookupSessionProject(1, "s", fetchImpl, 20)).resolves.toBeUndefined();
	});
});
