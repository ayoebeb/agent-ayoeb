import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDraft, DRAFT_KEPT_MS, readDraft, replyDraftKey, writeDraft } from "./lib/drafts";
import { fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", "secret12");
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const baseRoutes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer"), project("yoobi", "Yoobi")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: "2026-12-22T09:00:00Z" })] },
	"GET /api/v1/sessions": { sessions: [] },
	"GET /api/v1/stand": { items: [standItem(), standItem({ id: "other-1", title: "Another question", options: [] })], auto: [] },
	"GET /api/v1/autopilot": { runs: [] },
	"GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "user", "Status?")]),
};

const drafts = () =>
	Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index) ?? "").filter((key) => key.startsWith("ao.pwa.draft."));

/** Opens the card of the Do now item and starts a reply in it. */
async function openReply() {
	await userEvent.click(await screen.findByRole("button", { name: "Other choices" }));
	const card = await screen.findByRole("dialog", { name: "Merge the login fix?" });
	await userEvent.click(within(card).getByRole("button", { name: "Reply" }));
	return { card, box: within(card).getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement };
}

describe("the draft store", () => {
	it("keeps text, treats spaces as nothing, and drops an old draft", () => {
		writeDraft("a", "half a sentence", 1_000);
		expect(readDraft("a", 2_000)).toBe("half a sentence");
		writeDraft("a", "   ", 3_000);
		expect(readDraft("a", 3_000)).toBe("");
		writeDraft("b", "old", 1_000);
		expect(readDraft("b", 1_000 + DRAFT_KEPT_MS + 1)).toBe("");
		expect(window.localStorage.getItem("ao.pwa.draft.b")).toBeNull();
		writeDraft("c", "x");
		clearDraft("c");
		expect(readDraft("c")).toBe("");
	});

	it("survives storage that is off or holds something that is not a draft", () => {
		window.localStorage.setItem("ao.pwa.draft.z", "not json");
		expect(readDraft("z")).toBe("");
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("full");
		});
		expect(() => writeDraft("y", "text")).not.toThrow();
		vi.restoreAllMocks();
	});
});

describe("a half-typed reply on a Stand item", () => {
	const ways: [string, () => Promise<void>][] = [
		["the X button", async () => void (await userEvent.click(screen.getByRole("button", { name: "Close" })))],
		["Escape", async () => void (await userEvent.keyboard("{Escape}"))],
		["a tap outside", async () => void (await userEvent.click(document.querySelector(".pwa-sheet-backdrop") as HTMLElement))],
		[
			"the back gesture",
			async () => {
				await act(async () => {
					window.history.back();
					await new Promise((resolve) => setTimeout(resolve, 50));
				});
			},
		],
	];

	it.each(ways)("is still there after closing with %s", async (_name, close) => {
		fakePc(baseRoutes);
		renderApp();
		const { box } = await openReply();
		await userEvent.type(box, "Yes, but only after the");

		await close();
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Merge the login fix?" })).toBeNull());

		await userEvent.click(await screen.findByRole("button", { name: "Other choices" }));
		const card = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		// The reply is open again, with the words, and the keyboard is not raised by itself.
		const again = within(card).getByRole("textbox", { name: "Reply" });
		expect(again).toHaveValue("Yes, but only after the");
		expect(again).not.toHaveFocus();
	});

	it("is written as it is typed and belongs to its own item", async () => {
		fakePc(baseRoutes);
		renderApp();
		const { box } = await openReply();
		await userEvent.type(box, "kept");
		expect(drafts()).toHaveLength(1);
		expect(drafts()[0]).toBe(`ao.pwa.draft.${replyDraftKey("local:mer:merge-42")}`);
		expect(window.localStorage.getItem(drafts()[0] ?? "")).toContain("kept");

		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Merge the login fix?" })).toBeNull());

		// Another item does not see it.
		await userEvent.click(await screen.findByRole("button", { name: /Another question/ }));
		const other = await screen.findByRole("dialog", { name: "Another question" });
		if (!within(other).queryByRole("textbox", { name: "Reply" })) await userEvent.click(within(other).getByRole("button", { name: "Reply" }));
		expect(within(other).getByRole("textbox", { name: "Reply" })).toHaveValue("");
	});

	it("is cleared once it is sent", async () => {
		fakePc({ ...baseRoutes, "POST /api/v1/stand/projects/mer/items/merge-42/answer": {} });
		renderApp();
		const { card, box } = await openReply();
		await userEvent.type(box, "Go ahead");
		expect(drafts()).toHaveLength(1);

		await userEvent.click(within(card).getByRole("button", { name: "Send reply" }));
		await waitFor(() => expect(drafts()).toHaveLength(0));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Merge the login fix?" })).toBeNull());

		await userEvent.click(await screen.findByRole("button", { name: "Other choices" }));
		const again = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		expect(within(again).queryByRole("textbox", { name: "Reply" })).toBeNull();
	});

	it("stays when sending fails", async () => {
		fakePc({ ...baseRoutes, "POST /api/v1/stand/projects/mer/items/merge-42/answer": () => new Response("{}", { status: 500 }) });
		renderApp();
		const { card, box } = await openReply();
		await userEvent.type(box, "Go ahead");
		await userEvent.click(within(card).getByRole("button", { name: "Send reply" }));
		await within(card).findByRole("alert");
		expect(box).toHaveValue("Go ahead");
		expect(drafts()).toHaveLength(1);
	});
});

describe("the task text of the New task sheet", () => {
	async function openSheet() {
		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		await userEvent.click(await screen.findByRole("button", { name: "New task" }));
		const sheet = await screen.findByRole("dialog", { name: "New task" });
		return { sheet, box: within(sheet).getByLabelText("Task") as HTMLTextAreaElement };
	}

	it("stays after Cancel and after the back gesture, and is cleared once the task starts", async () => {
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/orchestrators/delegate": { workerId: "mer-2" } });
		renderApp();
		let { sheet, box } = await openSheet();
		await userEvent.type(box, "Update the price list");

		await userEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "New task" })).toBeNull());
		({ sheet, box } = await openSheet());
		expect(box).toHaveValue("Update the price list");

		await act(async () => {
			window.history.back();
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "New task" })).toBeNull());
		({ sheet, box } = await openSheet());
		expect(box).toHaveValue("Update the price list");

		await userEvent.click(within(sheet).getByRole("button", { name: "Start" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "New task" })).toBeNull());
		expect(drafts()).toHaveLength(0);
		({ box } = await openSheet());
		expect(box).toHaveValue("");
	});
});

describe("the close button of the usage limit sheet", () => {
	it("is named Close, like the other sheets", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": {
				items: [],
				auto: [
					{
						kind: "usage_prompt",
						group: "you",
						projectId: "mer",
						projectName: "Mer",
						sessionId: "",
						key: "limit-1",
						title: "Codex usage",
						detail: "",
						who: "",
						status: "",
						review: "",
						since: "2026-12-18T10:00:00Z",
					},
				],
			},
			"GET /api/v1/agents/accounts/limit-prompts": { prompts: [] },
		});
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Switch account or wait" }));
		const sheet = await screen.findByRole("dialog", { name: /Usage limit reached/ });
		expect(within(sheet).getByRole("button", { name: "Close" })).toBeInTheDocument();
		expect(within(sheet).queryByRole("button", { name: "Back" })).toBeNull();
	});
});
