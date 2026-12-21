import { beforeEach, describe, expect, it, vi } from "vitest";

const captured: Array<{ event: string; properties?: Record<string, unknown> }> = [];
const contexts: Array<Record<string, unknown>> = [];

vi.mock("./telemetry", () => ({
	captureRendererEvent: vi.fn(async (event: string, properties?: Record<string, unknown>) => {
		captured.push({ event, properties });
	}),
	setCloudTelemetryContext: vi.fn((context: Record<string, unknown>) => {
		contexts.push(context);
	}),
}));

import type { CloudCpClient } from "./cloud-cp/client";
import type { CloudCpMeResponse, CloudCpSession } from "./cloud-cp/types";
import {
	instrumentCloudClient,
	noteCloudSession,
	reportCloudOffering,
	reportPlanRefusal,
	resetCloudTelemetryForTest,
} from "./cloud-telemetry";

function session(overrides: Partial<CloudCpSession> = {}): CloudCpSession {
	return {
		id: "session-1",
		orgId: "org-1",
		projectId: "project-1",
		kind: "worker",
		harness: "claude-code",
		displayName: "Fix the bug",
		branch: "main",
		mode: "trusted",
		interfaceMode: "tui",
		deniedCommands: [],
		activityState: "idle",
		status: "working",
		runtimeConnected: false,
		sandboxProvider: "freestyle",
		observedState: "provisioning",
		isTerminated: false,
		prs: [],
		createdAt: new Date().toISOString(),
		...overrides,
	} as CloudCpSession;
}

function fakeClient(overrides: Partial<CloudCpClient> = {}): CloudCpClient {
	return {
		me: vi.fn(async () => ({ user: { id: "u", email: "a@b.c", displayName: "A", authProvider: "workos" }, organizations: [] })),
		createSession: vi.fn(async () => ({ session: session() })),
		listSessions: vi.fn(async () => ({ items: [], page: { hasMore: false } })),
		getSession: vi.fn(async () => ({ session: session() })),
		createGitHubProject: vi.fn(async () => ({ project: { id: "project-9" } })),
		...overrides,
	} as unknown as CloudCpClient;
}

const events = () => captured.map((entry) => entry.event);

beforeEach(() => {
	captured.length = 0;
	contexts.length = 0;
	resetCloudTelemetryForTest();
	window.sessionStorage.clear();
});

describe("cloud funnel telemetry", () => {
	it("counts a sign-in only when a new user signs in, not on mount or token refresh", () => {
		const account = { authProvider: "workos", user: { id: "user-1" } };
		noteCloudSession(null, true);
		noteCloudSession(account, false);
		noteCloudSession(account, false);
		noteCloudSession(account, true);
		expect(events()).toEqual(["ao.renderer.cloud_signed_in"]);
		noteCloudSession(null, false);
		noteCloudSession(account, false);
		expect(events()).toEqual(["ao.renderer.cloud_signed_in", "ao.renderer.cloud_signed_in"]);

		resetCloudTelemetryForTest();
		captured.length = 0;
		noteCloudSession(account, true);
		expect(events()).toEqual([]);
	});

	it("records the offering from /me once and tolerates a control plane without it", async () => {
		const me = {
			user: { id: "u", email: "a@b.c", displayName: "A", authProvider: "workos" },
			organizations: [{ id: "org-1", slug: "o", displayName: "O", role: "owner" }],
			sandboxProviders: { available: ["freestyle"], default: "freestyle" },
			offering: { providers: ["freestyle"], defaultProvider: "freestyle", kind: "b2c", features: [] },
		} as unknown as CloudCpMeResponse;
		const client = instrumentCloudClient(fakeClient({ me: vi.fn(async () => me) } as Partial<CloudCpClient>));
		await client.me();
		await client.me();
		expect(events()).toEqual(["ao.renderer.cloud_offering_resolved"]);
		expect(captured[0]?.properties).toMatchObject({ org_kind: "b2c", default_provider: "freestyle", provider_count: 1 });
		expect(contexts.at(-1)).toEqual({ orgId: "org-1", orgKind: "b2c" });

		reportCloudOffering({ ...me, offering: undefined } as unknown as CloudCpMeResponse);
		expect(captured.at(-1)?.properties).toMatchObject({ org_kind: "unknown", default_provider: "freestyle" });

		// A project created without an explicit provider reports the org default.
		await client.createGitHubProject("org-1", { githubRepositoryId: "42", displayName: "acme/secret-repo" });
		expect(captured.at(-1)).toMatchObject({ event: "ao.renderer.cloud_project_created", properties: { provider: "freestyle", project_id: "project-9" } });
		expect(JSON.stringify(captured.at(-1))).not.toContain("secret-repo");
	});

	it("splits plan refusals from limits", () => {
		reportPlanRefusal("PLAN_REQUIRED", true);
		reportPlanRefusal("WEEKLY_LIMIT_REACHED", false);
		expect(captured).toEqual([
			{ event: "ao.renderer.cloud_plan_refusal_shown", properties: { code: "PLAN_REQUIRED", shown: true } },
			{ event: "ao.renderer.cloud_limit_reached", properties: { code: "WEEKLY_LIMIT_REACHED", shown: false } },
		]);
	});

	it("passes other client methods through untouched", async () => {
		const deleteSession = vi.fn(async () => undefined);
		const client = instrumentCloudClient(fakeClient({ deleteSession } as unknown as Partial<CloudCpClient>));
		await client.deleteSession("org-1", "session-1");
		expect(deleteSession).toHaveBeenCalledWith("org-1", "session-1");
		expect(events()).toEqual([]);
	});
});
