import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Markdown from "./components/Markdown";
import { applyTheme, followSystemTheme } from "./lib/theme";
import { fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

const PASSWORD = "secret12";

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", PASSWORD);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const NOW = "2026-12-22T09:00:00Z";

const run = (overrides: Record<string, unknown> = {}) => ({
	id: "run-1",
	sessionId: "mer-orch",
	projectId: "mer",
	task: "Make the importer twice as fast",
	criteria: "All tests pass and the import takes under 2 minutes",
	state: "running",
	endReason: "",
	iteration: 3,
	maxIterations: 30,
	lastGap: "The slow query is not fixed yet",
	permissionsAllowed: 0,
	permissionsDenied: 0,
	startedAt: NOW,
	openParkedItemCount: 0,
	...overrides,
});

const view = (runValue: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
	run: runValue,
	events: [],
	parked: [],
	warnings: [],
	...extra,
});

const baseRoutes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer"), project("yoobi", "Yoobi")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: NOW })] },
	"GET /api/v1/sessions": { sessions: [session()] },
	"GET /api/v1/stand": { items: [standItem()], auto: [] },
	"GET /api/v1/autopilot": { runs: [] },
	"GET /api/v1/sessions/mer-orch/autopilot": view(undefined),
	"GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review.")]),
};

async function openChat() {
	await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
}

describe("Stand: the big button", () => {
	it("sends the recommended choice at once, with no second screen", async () => {
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/stand/projects/mer/items/merge-42/answer": { item: {} } });
		renderApp();

		const hero = await screen.findByRole("region", { name: "Do now" });
		await userEvent.click(within(hero).getByRole("button", { name: /Ship it/ }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		expect(calls.find((call) => call.method === "POST")?.body).toEqual({ kind: "option", option: 0, revision: "r1" });
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("still asks first when the choice is hard to undo, also from the big button", async () => {
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [standItem({ confirm: true })], auto: [] },
			"POST /api/v1/stand/projects/mer/items/merge-42/answer": { item: {} },
		});
		renderApp();

		const hero = await screen.findByRole("region", { name: "Do now" });
		await userEvent.click(within(hero).getByRole("button", { name: /Ship it/ }));

		const sure = await screen.findByRole("alertdialog", { name: "Confirm" });
		expect(sure).toHaveTextContent("This one is hard to undo.");
		expect(calls.some((call) => call.method === "POST")).toBe(false);

		await userEvent.click(within(sure).getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ kind: "option", option: 0 });
	});

	it("does not send when Cancel is pressed on the confirmation", async () => {
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [standItem({ confirm: true })], auto: [] } });
		renderApp();

		await userEvent.click(within(await screen.findByRole("region", { name: "Do now" })).getByRole("button", { name: /Ship it/ }));
		await userEvent.click(within(await screen.findByRole("alertdialog", { name: "Confirm" })).getByRole("button", { name: "Cancel" }));

		expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
		expect(calls.some((call) => call.method === "POST")).toBe(false);
	});

	it("shows a run of Autopilot as one strip above the card and opens its chat", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/autopilot": { runs: [run()] } });
		renderApp();

		const strip = await screen.findByRole("button", { name: /Autopilot on · 4 of 30/ });
		await userEvent.click(strip);
		expect(await screen.findByText("Two PRs wait for review.")).toBeInTheDocument();
	});
});

describe("Autopilot in a chat", () => {
	it("starts from the chip, with the limits written out, and posts the task", async () => {
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/sessions/mer-orch/autopilot": { run: run() } });
		renderApp();
		await openChat();

		await userEvent.click(await screen.findByRole("button", { name: "Autopilot" }));
		const sheet = await screen.findByRole("dialog", { name: "Autopilot" });
		expect(sheet).toHaveTextContent(/never spends money/i);
		expect(sheet).toHaveTextContent(/parked for you/i);

		await userEvent.type(within(sheet).getByLabelText("Task"), "Make the importer faster");
		await userEvent.click(within(sheet).getByRole("button", { name: "Start Autopilot" }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		const started = calls.find((call) => call.method === "POST");
		expect(started?.path).toBe("/api/v1/sessions/mer-orch/autopilot");
		expect(started?.body).toEqual({ task: "Make the importer faster" });
	});

	it("stops with one tap and no question, and keeps the message box while it runs", async () => {
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/autopilot": { runs: [run()] },
			"GET /api/v1/sessions/mer-orch/autopilot": view(run()),
			"POST /api/v1/sessions/mer-orch/autopilot/stop": {},
		});
		renderApp();
		await openChat();

		const card = await screen.findByRole("region", { name: "Autopilot" });
		expect(screen.getByLabelText("Message")).toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: "Stop Autopilot" }));

		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/autopilot/stop"))).toBe(true));
		expect(screen.queryByRole("dialog", { name: "Autopilot" })).not.toBeInTheDocument();
		expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
	});

	it("shows what it parked for the owner, lets them mark it handled, and continue", async () => {
		const parkedItem = { id: "ev-9", kind: "parked", summary: "Pay the invoice for the test server", detail: "It needs a card, so Autopilot did not do it.", createdAt: NOW };
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/autopilot": { runs: [run({ state: "parked", openParkedItemCount: 1 })] },
			"GET /api/v1/sessions/mer-orch/autopilot": view(run({ state: "parked", openParkedItemCount: 1 }), { parked: [parkedItem], events: [parkedItem] }),
			"POST /api/v1/autopilot/items/ev-9/resolve": {},
			"POST /api/v1/sessions/mer-orch/autopilot/resume": {},
		});
		renderApp();
		await openChat();

		const card = await screen.findByRole("region", { name: "Autopilot" });
		expect(await within(card).findByText("Pay the invoice for the test server")).toBeInTheDocument();
		expect(within(card).getByRole("button", { name: "Stop Autopilot" })).toBeInTheDocument();

		await userEvent.click(within(card).getByRole("button", { name: "Mark handled" }));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/autopilot/items/ev-9/resolve")).toBe(true));

		await userEvent.click(within(card).getByRole("button", { name: "Continue" }));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/sessions/mer-orch/autopilot/resume")).toBe(true));
	});

	it("offers Undo for what it decided alone, once", async () => {
		const decision = { id: "ev-4", kind: "decision", summary: "Kept the old cache format", basedOn: ["a"], confidence: "high", createdAt: NOW };
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/sessions/mer-orch/autopilot": view(run({ state: "done", endedAt: NOW, endReason: "done" }), {
				report: { mergedPrs: [], decisions: [decision], parked: [], gaps: [] },
			}),
			"POST /api/v1/autopilot/items/ev-4/undo": {},
		});
		renderApp();
		await openChat();

		const card = await screen.findByRole("region", { name: "Autopilot" });
		await userEvent.click(within(card).getByRole("button", { name: /Autopilot finished/ }));
		await userEvent.click(await within(card).findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/autopilot/items/ev-4/undo")).toBe(true));
	});

	it("survives being mounted twice and still opens one sheet", async () => {
		fakePc({ ...baseRoutes });
		renderApp({ strict: true });
		await openChat();

		await userEvent.click(await screen.findByRole("button", { name: "Autopilot" }));
		expect(await screen.findAllByRole("dialog", { name: "Autopilot" })).toHaveLength(1);
	});
});

describe("Workers and chats", () => {
	it("groups workers by what they need from the owner", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/sessions": {
				sessions: [
					session({ id: "mer-1", displayName: "Fix login", status: "working", displayStatus: "Working" }),
					session({ id: "mer-2", displayName: "Write docs", status: "needs_input", displayStatus: "Needs input" }),
				],
			},
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		expect(await screen.findByRole("button", { name: /Fix login/ })).toBeInTheDocument();
		const groups = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent ?? "");
		expect(groups.findIndex((text) => text.startsWith("Needs you"))).toBeLessThan(groups.findIndex((text) => text.startsWith("Working")));
	});

	it("puts the chat that needs the owner first and marks a run in the list", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/orchestrators": {
				sessions: [
					session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: "2026-12-22T09:30:00Z" }),
					session({ id: "yoobi-orch", kind: "orchestrator", projectId: "yoobi", displayName: "Yoobi orchestrator", lastEventAt: "2026-12-22T08:00:00Z" }),
				],
			},
			"GET /api/v1/autopilot": { runs: [run({ sessionId: "yoobi-orch", projectId: "yoobi", state: "parked", openParkedItemCount: 1 })] },
			"GET /api/v1/sessions/yoobi-orch/conversation": snapshot([message(1, "assistant", "I parked one thing.")]),
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		const rows = await screen.findAllByRole("button", { name: /^(Mer|Yoobi)/ });
		expect(rows[0]).toHaveTextContent("Yoobi");
		expect(rows[0]).toHaveTextContent(/Autopilot parked/);
	});
});

describe("Chat list preview", () => {
	it("shows words, not Markdown marks", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "assistant", "## Samenvatting\n\nEr wachten **twee** pull requests, zie [het rapport](https://example.com/r).")]) });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		const row = await screen.findByRole("button", { name: /^Mer/ });
		await waitFor(() => expect(row).toHaveTextContent("Samenvatting Er wachten twee pull requests, zie het rapport."));
	});
});

describe("Formatted text", () => {
	it("makes a paragraph that is only a link into a row, and leaves a link inside a sentence alone", () => {
		const { container } = render(<Markdown text={"See this:\n\n[the report](https://example.com/report)\n\nOr read [the notes](https://example.com/notes) first."} />);
		const rows = container.querySelectorAll("p.pwa-link-row");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toHaveTextContent("the report");
		expect(container.querySelectorAll("p")).toHaveLength(3);
	});
});

describe("Light and dark", () => {
	it("follows the phone's own setting and switches live", () => {
		const root = document.createElement("html");
		let listener: (() => void) | undefined;
		const list = { matches: true, addEventListener: (_: string, fn: () => void) => (listener = fn), removeEventListener: vi.fn() };
		const stop = followSystemTheme(root, (() => list) as unknown as typeof window.matchMedia);
		expect(root.getAttribute("data-theme")).toBe("light");

		list.matches = false;
		listener?.();
		expect(root.hasAttribute("data-theme")).toBe(false);

		stop();
		expect(list.removeEventListener).toHaveBeenCalled();
	});

	it("applies and removes the light theme", () => {
		const root = document.createElement("html");
		applyTheme(root, true);
		expect(root.dataset.theme).toBe("light");
		applyTheme(root, false);
		expect(root.dataset.theme).toBeUndefined();
	});
});
