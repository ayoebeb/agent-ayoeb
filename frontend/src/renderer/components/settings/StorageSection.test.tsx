import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get, post, del } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn() }));
vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: get, POST: post, DELETE: del },
	apiErrorMessage: () => "daemon unavailable",
}));

import { StorageSection } from "./StorageSection";

const git = { status: "clean", detached: false, locked: false, changed: 0, untracked: 0, unpushed: 0, unpushedUnknown: false };
const row = {
	projectId: "kassa",
	outside: false,
	orchestrator: false,
	rebuildable: [],
	sizeUnknown: false,
	live: [],
	processes: [],
	localFiles: [],
	pullRequests: [],
	git,
};
const report = {
	generatedAt: "2026-12-01T12:00:00Z",
	durationMs: 1000,
	worktreeRoot: "/ao/data/worktrees",
	totals: {
		worktrees: 2,
		worktreeBytes: 2_500_000_000,
		rebuildableBytes: 1_600_000_000,
		unknownWorktrees: 1,
		unknownBytes: 1_850_000_000,
		removableBytes: 0,
		cacheBytes: 5_000_000,
		tempBytes: 0,
	},
	worktrees: [
		{
			...row,
			path: "/ao/data/worktrees/kassa/kassa-34",
			name: "kassa-34",
			known: true,
			sessionId: "kassa-34",
			sessionName: "Till sync",
			sessionState: "idle",
			bytes: 650_000_000,
			rebuildableBytes: 0,
			verdict: "no",
			rule: "session_open",
		},
		{
			...row,
			path: "/ao/data/worktrees/kassa/kassa-34-bon",
			name: "kassa-34-bon",
			known: false,
			ownerSessionId: "kassa-34",
			ownerSessionName: "Till sync",
			ownerState: "terminated",
			bytes: 1_850_000_000,
			rebuildableBytes: 1_600_000_000,
			sizeUnknown: true,
			git: { ...git, unpushedUnknown: true },
			verdict: "unknown",
			rule: "remote_unknown",
		},
		{
			...row,
			path: "/ao/data/worktrees/kassa/kassa-52",
			name: "kassa-52",
			known: true,
			sessionId: "kassa-52",
			sessionState: "terminated",
			bytes: 1_000,
			rebuildableBytes: 0,
			pullRequests: [
				{ number: 1200, url: "https://github.com/o/r/pull/1200", state: "merged" },
				{ number: 1234, url: "https://github.com/o/r/pull/1234", state: "open" },
				{ number: 1235, url: "https://github.com/o/r/pull/1235", state: "closed" },
			],
			prStatus: "not_merged",
			verdict: "no",
			rule: "pr_not_merged",
		},
	],
	caches: [{ key: "nuget", path: "/home/.nuget/packages", bytes: 5_000_000, sizeUnknown: false }],
	temp: [],
	data: [],
	database: { path: "/ao/data/ao.db", bytes: 1_700_000_000, freeBytes: 0, unknown: false, tables: [{ name: "events", rows: 10, approxBytes: 900 }] },
	disk: { totalBytes: 1_000_000_000_000, freeBytes: 159_000_000_000 },
	warnings: [],
};

function renderSection() {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<StorageSection />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	get.mockReset();
	post.mockReset();
	del.mockReset();
});

describe("StorageSection", () => {
	it("measures only when asked", async () => {
		get.mockResolvedValue({ data: { running: false } });
		post.mockResolvedValue({ data: { running: true, step: "worktrees" } });
		del.mockResolvedValue({ data: { running: false } });
		renderSection();

		expect(await screen.findByText(/Not measured yet/)).toBeInTheDocument();
		expect(post).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: "Measure" }));
		expect(post).toHaveBeenCalledWith("/api/v1/disk-report");
		expect(await screen.findByText("Measuring: worktrees")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(del).toHaveBeenCalledWith("/api/v1/disk-report");
	});

	it("shows an unknown worktree with its likely owner and why it may not go, with nothing to delete", async () => {
		get.mockResolvedValue({ data: { running: false, report } });
		renderSection();

		const rows = await screen.findAllByTestId("storage-worktree");
		// Biggest first.
		const unknown = within(rows[0]);
		expect(unknown.getByText("kassa-34-bon")).toBeInTheDocument();
		expect(unknown.getByText("Unknown to AO")).toBeInTheDocument();
		expect(unknown.getByText(/Probably from Till sync/)).toBeInTheDocument();
		expect(unknown.getByText("Unknown")).toBeInTheDocument();
		expect(unknown.getByText("Could not tell whether it was pushed")).toBeInTheDocument();
		expect(unknown.getByText("at least 1.85 GB")).toBeInTheDocument();
		expect(within(rows[1]).getByText("The session is not terminated")).toBeInTheDocument();
		expect(within(rows[2]).getByText("PR not merged (#1234 open, #1235 closed)")).toBeInTheDocument();
		expect(screen.getByText("NuGet packages")).toBeInTheDocument();
		expect(screen.getByText("159 GB of 1,000 GB")).toBeInTheDocument();

		expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Measure again", "Plan cleanup"]);
	});

	it("lists leftovers with what a cleanup would remove and what it would keep, and why", async () => {
		const leftovers = [
			{
				kind: "session_temp",
				path: "/ao/data/temp/kassa-9",
				bytes: 5_000_000,
				sizeUnknown: false,
				reason: "Temp folder of an ended session",
				cleanup: "would_remove",
			},
			{
				kind: "go_cache",
				path: "/ao/tools/gocache",
				bytes: 3_000_000_000,
				sizeUnknown: false,
				reason: "Shared Go build cache, 3.0 GB of the 10 GB limit",
				cleanup: "kept",
				keptBecause: "it is under the limit",
			},
		];
		get.mockResolvedValue({ data: { running: false, report: { ...report, leftovers } } });
		renderSection();

		expect(await screen.findByText("/ao/data/temp/kassa-9")).toBeInTheDocument();
		expect(screen.getByText("Would remove")).toBeInTheDocument();
		expect(screen.getByText("Kept: it is under the limit")).toBeInTheDocument();
		expect(screen.getByText("Shared Go build cache, 3.0 GB of the 10 GB limit")).toBeInTheDocument();
		// Still nothing here that deletes: planning is a dry run.
		expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Measure again", "Plan cleanup"]);
	});

	it("cancels the cleanup it shows by its operation id", async () => {
		get.mockImplementation(async (path: string) =>
			path === "/api/v1/disk-cleanup"
				? { data: { operationId: "op1", running: true, phase: "applying", step: "Go build cache" } }
				: { data: { running: false } },
		);
		del.mockResolvedValue({ data: { operationId: "op1", running: false } });
		renderSection();

		expect(await screen.findByText("Removing: Go build cache")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(del).toHaveBeenCalledWith("/api/v1/disk-cleanup", { params: { query: { operation: "op1" } } });
	});

	it("removes only after the confirmation that lists the plan's items", async () => {
		const plan = {
			id: "abc123",
			createdAt: "2026-12-03T12:00:00Z",
			expiresAt: "2026-12-03T13:00:00Z",
			freesBytes: 4_600_000_000,
			logPath: "/ao/data/disk-cleanup.log",
			items: [{ kind: "go_cache", path: "/ao/tools/gocache", bytes: 4_600_000_000, count: 18, reason: "Over the limit" }],
			kept: [{ kind: "go_cache", path: "/ao/tools/other-cache", bytes: 1_000, reason: "it is under the limit" }],
		};
		get.mockImplementation(async (path: string) =>
			path === "/api/v1/disk-cleanup" ? { data: { running: false, plan } } : { data: { running: false } },
		);
		post.mockResolvedValue({
			data: {
				running: false,
				result: {
					planId: "abc123",
					finishedAt: "2026-12-03T12:05:00Z",
					freedBytes: 0,
					logPath: "/ao/data/disk-cleanup.log",
					outcomes: [{ kind: "go_cache", path: "/ao/tools/gocache", removed: false, bytes: 0, count: 0, skipped: "Go is running" }],
				},
			},
		});
		renderSection();

		expect(await screen.findByText("Would free about 4.6 GB")).toBeInTheDocument();
		expect(screen.getByText("it is under the limit")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Remove these" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("/ao/tools/gocache")).toBeInTheDocument();
		// Before confirming: what the periodic process check does not cover.
		expect(within(dialog).getByText(/every 2 seconds, not continuously.*can fail once and then rebuild/)).toBeInTheDocument();
		expect(within(dialog).queryByText("/ao/tools/other-cache")).not.toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(post).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: "Remove these" }));
		await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
		expect(post).toHaveBeenCalledWith("/api/v1/disk-cleanup/apply", { body: { planId: "abc123" } });
		expect(await screen.findByText("Go is running")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Remove these" })).not.toBeInTheDocument();
	});

	it("says quietly when the report cannot be loaded, and alerts when measuring fails", async () => {
		get.mockResolvedValue({ error: { message: "boom" } });
		post.mockResolvedValue({ error: { message: "boom" } });
		renderSection();
		expect(await screen.findByText("daemon unavailable")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Measure" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("daemon unavailable");
	});
});
