import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Markdown from "./components/Markdown";
import { applyTheme, followSystemTheme } from "./lib/theme";
import { errorReply, fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

const PASSWORD = "secret12";

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", PASSWORD);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

// Relative to the real clock: ChatView hides a finished report after a day, so a fixed date rots.
const NOW = new Date().toISOString();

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

	it("shows a run of Autonomous as one strip above the card and opens its chat", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/autopilot": { runs: [run()] } });
		renderApp();

		const strip = await screen.findByRole("button", { name: /Autonomous on · 4 of 30/ });
		await userEvent.click(strip);
		expect(await screen.findByText("Two PRs wait for review.")).toBeInTheDocument();
	});
});

describe("Stand card explanation", () => {
	it("shows the whole explanation, formatted, above the choices, with no fold", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [standItem({ detail: "Zo herstart je Ayo:\n\n1. Sluit **alle** vensters\n2. Start Ayo opnieuw\n\nDaarna openen chats op je iPhone." })], auto: [] },
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		const sheet = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		expect(within(sheet).queryByText("Why am I asked?")).not.toBeInTheDocument();
		expect(sheet.querySelector("details")).toBeNull();
		const text = within(sheet).getByText(/Zo herstart je Ayo/);
		expect(within(sheet).getByText("alle").tagName).toBe("STRONG");
		expect(sheet.querySelectorAll("ol li")).toHaveLength(2);
		const choice = within(sheet).getByRole("button", { name: /Ship it/ });
		expect(text.compareDocumentPosition(choice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});
});

describe("Stand: each Autonomous run once", () => {
	const runItem = (detail: string, overrides: Record<string, unknown> = {}) => ({
		kind: "autonomous",
		key: "run-1",
		sessionId: "mer-orch",
		projectId: "mer",
		projectName: "Mer",
		who: "mer-orch",
		title: "Make the importer twice as fast",
		detail,
		group: detail === "parked" ? "you" : "others",
		since: NOW,
		...overrides,
	});
	const parkedItem = { kind: "autopilot_parked", key: "ev-9", sessionId: "mer-orch", projectId: "mer", projectName: "Mer", who: "mer-orch", title: "Pay the invoice for the test server", detail: "", group: "you", since: NOW };
	const strips = () => screen.queryAllByRole("button", { name: /Autonomous (on|parked|paused)/ });

	it("shows a working run as one strip, not also as a row, and does not count it", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [runItem("4/30")] },
			"GET /api/v1/autopilot": { runs: [run()] },
		});
		renderApp();

		await waitFor(() => expect(strips()).toHaveLength(1));
		expect(screen.queryByText("Make the importer twice as fast")).not.toBeInTheDocument();
		expect(screen.queryByRole("region", { name: "Do now" })).not.toBeInTheDocument();
		expect(screen.queryByText(/thing(s)? waits? for you/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Stand$/ })).toBeInTheDocument();
	});

	it("shows a parked run as one strip, keeps its parked item, and counts only that item", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [runItem("parked"), parkedItem] },
			"GET /api/v1/autopilot": { runs: [run({ state: "parked", openParkedItemCount: 1 })] },
		});
		renderApp();

		expect(await screen.findByText("Pay the invoice for the test server")).toBeInTheDocument();
		expect(strips()).toHaveLength(1);
		expect(strips()[0]).toHaveTextContent("Autonomous parked · needs you");
		expect(screen.queryByText("Make the importer twice as fast")).not.toBeInTheDocument();
		expect(screen.getByText("1 thing waits for you")).toBeInTheDocument();
		expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name: /Stand/ })).toHaveTextContent("1Stand");
	});

	it("shows the automatic item when the runs request fails, so a run never disappears", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [runItem("parked")] },
			"GET /api/v1/autopilot": () => errorReply(500, "BOOM", "The PC could not list runs"),
		});
		renderApp();

		expect(await screen.findByText("Make the importer twice as fast", {}, { timeout: 5000 })).toBeInTheDocument();
		expect(strips()).toHaveLength(0);
		expect(screen.getByText("1 thing waits for you")).toBeInTheDocument();
	});
});

describe("Autonomous in a chat", () => {
	it("starts from the chip, with the limits written out, and posts the task", async () => {
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/sessions/mer-orch/autopilot": { run: run() } });
		renderApp();
		await openChat();

		await userEvent.click(await screen.findByRole("button", { name: "Autonomous" }));
		const sheet = await screen.findByRole("dialog", { name: "Autonomous" });
		expect(sheet).toHaveTextContent(/never spends money/i);
		expect(sheet).toHaveTextContent(/parked for you/i);

		await userEvent.type(within(sheet).getByLabelText("Task"), "Make the importer faster");
		await userEvent.click(within(sheet).getByRole("button", { name: "Start Autonomous" }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		const started = calls.find((call) => call.method === "POST");
		expect(started?.path).toBe("/api/v1/sessions/mer-orch/autopilot");
		expect(started?.body).toEqual({ task: "Make the importer faster" });
	});

	it("sends the task exactly as typed, and keeps the text when the start fails", async () => {
		let attempts = 0;
		const calls = fakePc({
			...baseRoutes,
			"POST /api/v1/sessions/mer-orch/autopilot": () => (++attempts === 1 ? errorReply(500, "BOOM", "The PC could not start it") : { run: run() }),
		});
		renderApp();
		await openChat();

		await userEvent.click(await screen.findByRole("button", { name: "Autonomous" }));
		const typed = "  Maak de importer sneller,\n  en laat de tests groen.  ";
		await userEvent.type(within(await screen.findByRole("dialog", { name: "Autonomous" })).getByLabelText("Task"), typed);
		await userEvent.click(screen.getByRole("button", { name: "Start Autonomous" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(/could not start/i);
		expect(screen.getByLabelText("Task")).toHaveValue(typed);
		// Closing the sheet and opening it again after the failure still shows the text.
		await userEvent.click(screen.getByRole("button", { name: "Autonomous" }).closest(".pwa-sheet-backdrop") as HTMLElement);
		await userEvent.click(await screen.findByRole("button", { name: "Autonomous" }));
		expect(await screen.findByLabelText("Task")).toHaveValue(typed);

		await userEvent.click(screen.getByRole("button", { name: "Start Autonomous" }));
		await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(2));
		expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([{ task: typed }, { task: typed }]);
	});

	it("asks once before it stops, and keeps the message box while it runs", async () => {
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/autopilot": { runs: [run()] },
			"GET /api/v1/sessions/mer-orch/autopilot": view(run()),
			"POST /api/v1/sessions/mer-orch/autopilot/stop": {},
		});
		renderApp();
		await openChat();

		const card = await screen.findByRole("region", { name: "Autonomous" });
		expect(screen.getByLabelText("Message")).toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: "Stop Autonomous" }));

		const sure = await screen.findByRole("alertdialog", { name: "Confirm" });
		expect(sure).toHaveTextContent("Stop Autonomous?");
		expect(calls.some((call) => call.path.endsWith("/autopilot/stop"))).toBe(false);

		await userEvent.click(within(sure).getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
		expect(calls.some((call) => call.path.endsWith("/autopilot/stop"))).toBe(false);

		await userEvent.click(within(card).getByRole("button", { name: "Stop Autonomous" }));
		await userEvent.click(within(await screen.findByRole("alertdialog", { name: "Confirm" })).getByRole("button", { name: "Stop" }));
		await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/autopilot/stop"))).toHaveLength(1));
	});

	it("shows what it parked for the owner, lets them mark it handled, and continue", async () => {
		const parkedItem = { id: "ev-9", kind: "parked", summary: "Pay the invoice for the test server", detail: "It needs a card, so Autonomous did not do it.", createdAt: NOW };
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/autopilot": { runs: [run({ state: "parked", openParkedItemCount: 1 })] },
			"GET /api/v1/sessions/mer-orch/autopilot": view(run({ state: "parked", openParkedItemCount: 1 }), { parked: [parkedItem], events: [parkedItem] }),
			"POST /api/v1/autopilot/items/ev-9/resolve": {},
			"POST /api/v1/sessions/mer-orch/autopilot/resume": {},
		});
		renderApp();
		await openChat();

		const card = await screen.findByRole("region", { name: "Autonomous" });
		expect(await within(card).findByText("Pay the invoice for the test server")).toBeInTheDocument();
		expect(within(card).getByRole("button", { name: "Stop Autonomous" })).toBeInTheDocument();

		await userEvent.click(within(card).getByRole("button", { name: "Mark handled" }));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/autopilot/items/ev-9/resolve")).toBe(true));

		await userEvent.click(within(card).getByRole("button", { name: "Continue" }));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/sessions/mer-orch/autopilot/resume")).toBe(true));
	});

	it("offers Undo for what it decided alone, once", async () => {
		const decision = { id: "ev-4", kind: "decision", summary: "Kept the old cache format", basedOn: ["a"], confidence: "high", createdAt: NOW };
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/sessions/mer-orch/autopilot": view(run({ state: "done", endedAt: new Date().toISOString(), endReason: "done" }), {
				report: { mergedPrs: [], decisions: [decision], parked: [], gaps: [] },
			}),
			"POST /api/v1/autopilot/items/ev-4/undo": {},
		});
		renderApp();
		await openChat();

		const card = await screen.findByRole("region", { name: "Autonomous" });
		await userEvent.click(within(card).getByRole("button", { name: /Autonomous finished/ }));
		await userEvent.click(await within(card).findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/autopilot/items/ev-4/undo")).toBe(true));
	});

	it("survives being mounted twice and still opens one sheet", async () => {
		fakePc({ ...baseRoutes });
		renderApp({ strict: true });
		await openChat();

		await userEvent.click(await screen.findByRole("button", { name: "Autonomous" }));
		expect(await screen.findAllByRole("dialog", { name: "Autonomous" })).toHaveLength(1);
	});
});

describe("Workers and chats", () => {
	it("lists what needs the owner first, and keeps merged and finished work in a closed Done group", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/sessions": {
				sessions: [
					session({ id: "mer-1", displayName: "Fix login", status: "working", displayStatus: "Working" }),
					session({ id: "mer-2", displayName: "Write docs", status: "needs_input", displayStatus: "Needs input" }),
					session({ id: "mer-3", displayName: "Importer", status: "mergeable", displayStatus: "Mergeable" }),
					session({ id: "mer-4", displayName: "Old price list", status: "merged", displayStatus: "Merged" }),
					session({ id: "mer-5", displayName: "Spelling", status: "idle", displayStatus: "Idle" }),
				],
			},
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		expect(await screen.findByRole("button", { name: /Fix login/ })).toBeInTheDocument();
		const groups = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent ?? "");
		expect(groups.map((text) => text.replace(/\s*\d+$/, ""))).toEqual(["Needs you", "Working", "Ready", "Done"]);
		expect(groups[2]).toMatch(/Ready\s*1/);
		expect(groups[3]).toMatch(/Done\s*2/);

		expect(screen.queryByRole("button", { name: /Old price list/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /^Done/ }));
		expect(screen.getByRole("button", { name: /Old price list/ })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Spelling/ })).toBeInTheDocument();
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
		expect(rows[0]).toHaveTextContent(/Autonomous parked/);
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
