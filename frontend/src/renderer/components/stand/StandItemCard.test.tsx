import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { standWaitingCount, type StandItem } from "../../lib/stand";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { StandItemCard } from "./StandItemCard";
import { sessionUiKey } from "../../lib/hosts";

const mocks = vi.hoisted(() => ({
	navigate: vi.fn(),
	post: vi.fn(),
	hostPost: vi.fn(),
	writeText: vi.fn(),
	openExternal: vi.fn(),
	openSessionLink: vi.fn(),
	key: vi.fn(),
	conversation: vi.fn(),
	loadOlder: vi.fn(),
	requestCard: vi.fn(),
	waiting: vi.fn(() => [] as unknown[]),
}));

vi.mock("../../hooks/useConversation", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useConversation")>()),
	useConversation: (sessionId?: string, hostId?: string) => ({
		isLoading: false,
		isLoadingOlder: false,
		hasOlder: false,
		loadOlder: mocks.loadOlder,
		...mocks.conversation(sessionId, hostId),
	}),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => mocks.navigate,
}));
vi.mock("../../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/api-client")>()),
	apiClient: { POST: mocks.post },
}));
vi.mock("../../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/host-clients")>()),
	clientForHost: () => ({ POST: mocks.hostPost }),
}));
vi.mock("../../lib/bridge", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../lib/bridge")>();
	return {
		...original,
		aoBridge: { ...original.aoBridge, clipboard: { writeText: mocks.writeText }, app: { ...original.aoBridge.app, openExternal: mocks.openExternal }, commandRuns: { key: mocks.key } },
	};
});
vi.mock("../../hooks/useStand", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useStand")>()),
	useStand: () => ({ items: mocks.waiting() }),
}));
vi.mock("../../lib/stand-open", () => ({ requestStandCard: mocks.requestCard }));
vi.mock("../../lib/use-session-link-navigation", () => ({ useSessionLinkNavigation: () => mocks.openSessionLink }));

const NOW = Date.parse("2026-11-30T12:00:00Z");

const item = (over: Partial<StandItem> = {}): StandItem => ({
	hostId: "local",
	projectId: "mer",
	projectName: "Mercury",
	sessionId: "mer-1",
	id: "merge-42",
	group: "you",
	title: "Merge the invoice export?",
	detail: "CI is green.",
	who: "",
	link: "",
	options: [{ label: "Merge now", recommended: true }, { label: "Wait", recommended: false }],
	command: "",
	confirm: false,
	answer: "",
	createdAt: "2026-11-30T11:00:00Z",
	updatedAt: "2026-11-30T11:55:00Z",
	revision: "rev-1",
	unconfirmed: false,
	...over,
});

const TITLE = "Merge the invoice export?";

/** A loaded chat in which turn-7 answered with `text`. */
const history = (text: string) => ({
	snapshot: {
		turns: [{ id: "turn-7", state: "completed", requestedAt: "2026-11-30T11:50:00Z" }],
		items: [
			{ id: "ask", kind: "message", role: "user", text: "How is it going?", turnId: "turn-7", sequence: 1, createdAt: "2026-11-30T11:50:00Z" },
			{ id: "answer", kind: "message", role: "assistant", text, turnId: "turn-7", sequence: 2, createdAt: "2026-11-30T11:54:00Z" },
		],
	},
});

/** Goes to the chat by way of the shown explanation's secondary link. */
async function openInChat() {
	if (!screen.queryByTestId("stand-explanation")) await choose("Show explanation");
	await userEvent.click(screen.getByRole("button", { name: "Open in chat" }));
}

/** Picks one of the card's actions: a button on an opened card, an entry of the "more options" menu on a closed one. */
async function choose(label: string) {
	const actions = screen.queryByTestId("stand-actions");
	const shown = actions ? within(actions).queryByRole("button", { name: label }) : null;
	if (shown) {
		await waitFor(() => expect(shown).toBeEnabled());
		return userEvent.click(shown);
	}
	if (label === "Show explanation") {
		const inline = screen.queryByRole("button", { name: label });
		if (inline) return userEvent.click(inline);
	}
	const trigger = screen.getByRole("button", { name: /^More options: / });
	await waitFor(() => expect(trigger).toBeEnabled());
	await userEvent.click(trigger);
	await userEvent.click(await screen.findByRole("menuitem", { name: label }));
	await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

/** Opens the card, which shows its explanation text, command and link. */
const expand = () => userEvent.click(screen.getByRole("button", { name: /^Merge the invoice export\?/, expanded: false }));

function renderCard(value: StandItem, props: { showProject?: boolean; copies?: number; panel?: boolean } = {}) {
	const client = new QueryClient();
	const view = (next: StandItem) => (
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<ul>
					<StandItemCard item={next} now={NOW} {...props} />
				</ul>
			</TooltipProvider>
		</QueryClientProvider>
	);
	const result = render(view(value));
	return { rerender: (next: StandItem) => result.rerender(view(next)), unmount: () => result.unmount() };
}

const answerRequest = (body: object, revision = "rev-1", headers: object = { "X-AO-Command-Run-Key": "desktop-key" }) => [
	"/api/v1/stand/projects/{projectId}/items/{itemId}/answer",
	{ params: { path: { projectId: "mer", itemId: "merge-42" } }, headers, body: { ...body, revision } },
];

describe("StandItemCard", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.waiting.mockReturnValue([]);
		mocks.post.mockResolvedValue({ error: undefined });
		mocks.hostPost.mockResolvedValue({ error: undefined });
		mocks.writeText.mockResolvedValue(undefined);
		mocks.key.mockResolvedValue("desktop-key");
		mocks.conversation.mockReturnValue({});
	});

	it("shows the explanation inside the card, as markdown, without leaving the Stand", async () => {
		mocks.conversation.mockReturnValue(history("The export is **ready** to merge."));
		renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
		expect(screen.queryByTestId("stand-explanation")).toBeNull();
		await choose("Show explanation");
		expect((await screen.findByText("ready")).tagName).toBe("STRONG");
		expect(screen.getByTestId("stand-explanation-text")).toHaveClass("max-h-56", "overflow-hidden");
		expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
		expect(screen.queryByText("How is it going?")).toBeNull();
		expect(mocks.conversation).toHaveBeenLastCalledWith("mer-1", undefined);
		expect(mocks.navigate).not.toHaveBeenCalled();
		expect(mocks.post).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: "Hide explanation" }));
		expect(screen.queryByTestId("stand-explanation")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Show explanation" }));
		expect(screen.getByText("ready")).toBeInTheDocument();
	});

	it("puts what the user has to do on top of the explanation, with the card's one button", async () => {
		mocks.conversation.mockReturnValue(history("The export is ready."));
		renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
		await choose("Show explanation");
		const next = screen.getByTestId("stand-next-action");
		expect(next).toHaveTextContent("What you need to do");
		expect(next).toHaveTextContent(TITLE);
		expect(screen.getByTestId("stand-details").firstElementChild).toBe(next);
		const buttons = screen.getAllByRole("button", { name: "Merge now" });
		expect(buttons).toHaveLength(1);
		expect(next).toContainElement(buttons[0]!);
		await userEvent.click(buttons[0]!);
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...answerRequest({ kind: "option", option: 0 })));
	});

	it("shows every action as a button on an opened card, with no menu", async () => {
		renderCard(item({ id: "all-actions", command: "gh auth login", link: "https://example.com/pr/42" }));
		expect(screen.queryByTestId("stand-actions")).toBeNull();
		expect(screen.getByRole("button", { name: /^More options: / })).toBeInTheDocument();
		await expand();
		const buttons = within(screen.getByTestId("stand-actions")).getAllByRole("button");
		expect(buttons.map((button) => button.textContent)).toEqual(["Merge now", "Wait", "Reply", "Done", "Copy command", "Open link", "Dismiss"]);
		expect(buttons[0]).toHaveAttribute("data-recommended");
		expect(buttons.filter((button) => button.hasAttribute("data-recommended"))).toHaveLength(1);
		expect(screen.queryByRole("button", { name: /^More options: / })).toBeNull();
		// Nothing is offered twice.
		expect(screen.getAllByRole("button", { name: "Merge now" })).toHaveLength(1);
		expect(within(screen.getByTestId("stand-command")).queryByRole("button")).toBeNull();
		expect(screen.queryByText("example.com/pr/42")).toBeNull();
	});

	it("shows an app card's lines first, has no reply or explanation, and a line opens that project's Stand at the card", async () => {
		const own = item({
			id: "morning",
			sessionId: "system",
			projectId: "assistant",
			title: "Good morning",
			detail: "Two things wait.",
			options: [
				{ label: "Mercury: Merge the invoice export?", recommended: false, openProject: "mer", openItem: "merge-42" },
				{ label: "Walk me through", recommended: false, deck: true },
				{ label: "Minder hiervan", recommended: false },
			],
		});
		mocks.waiting.mockReturnValue([item()].map((entry) => ({ ...entry, id: "merge-42", projectId: "mer" })));
		renderCard(own);
		await userEvent.click(screen.getByRole("button", { name: /^Good morning/, expanded: false }));
		const buttons = within(screen.getByTestId("stand-actions")).getAllByRole("button");
		const labels = buttons.map((button) => button.textContent);
		expect(labels[0]).toBe("Mercury: Merge the invoice export?");
		expect(labels[labels.length - 1]).toBe("Minder hiervan");
		expect(labels).not.toContain("Reply");
		expect(labels).not.toContain("Done");
		expect(screen.queryByRole("button", { name: "Show explanation" })).toBeNull();

		await userEvent.click(buttons[0]);
		expect(mocks.requestCard).toHaveBeenCalledWith({ hostId: "local", projectId: "mer", id: "merge-42" });
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "mer" } });
	});

	it("shows no explanation and no way to the chat on an app card, also in the panel", () => {
		renderCard(item({ id: "morning", sessionId: "system", projectId: "assistant", title: "Good morning", options: [{ label: "Walk me through", recommended: false, deck: true }] }), { panel: true });
		expect(screen.queryByTestId("stand-explanation")).toBeNull();
		expect(screen.queryByText(/explanation was not found/i)).toBeNull();
		expect(screen.queryByRole("button", { name: "Open in chat" })).toBeNull();
	});

	it("puts the recommended option first, wherever the orchestrator listed it", async () => {
		renderCard(item({ options: [{ label: "Wait", recommended: false }, { label: "Merge now", recommended: true }] }));
		await expand();
		const labels = within(screen.getByTestId("stand-actions")).getAllByRole("button").map((button) => button.textContent);
		expect(labels.slice(0, 2)).toEqual(["Merge now", "Wait"]);
	});

	it("opens the reply box right under the buttons", async () => {
		renderCard(item({ id: "inline-reply" }));
		await expand();
		await choose("Reply");
		expect(screen.getByTestId("stand-next-action")).toContainElement(screen.getByRole("textbox"));
		expect(within(screen.getByTestId("stand-actions")).getByRole("button", { name: "Reply" })).toHaveAttribute("aria-expanded", "true");
		await choose("Reply");
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("puts no limit on a reply: the box takes 20,000 characters and the whole text is sent", async () => {
		renderCard(item({ id: "long-reply" }));
		await expand();
		await choose("Reply");
		const box = screen.getByRole("textbox");
		expect(box).not.toHaveAttribute("maxlength");
		const long = "a".repeat(20_000);
		fireEvent.change(box, { target: { value: long } });
		expect(box).toHaveValue(long);
		await userEvent.click(screen.getByRole("button", { name: "Send" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalled());
		expect((mocks.post.mock.calls.at(-1)![1] as { body: { text: string } }).body.text).toHaveLength(20_000);
	});

	it("shows only the confirmation while one is asked", async () => {
		renderCard(item({ confirm: true }));
		await expand();
		await choose("Merge now");
		expect(screen.getByTestId("stand-confirm")).toBeInTheDocument();
		expect(screen.queryByTestId("stand-actions")).toBeNull();
	});

	it("says there is nothing to do on a card that is only for information", async () => {
		renderCard(item({ category: "info", options: [] }));
		await choose("Show explanation");
		expect(screen.getByTestId("stand-next-action")).toHaveTextContent("Nothing. This is for your information.");
	});

	it("starts a long explanation as its first lines, and opens it on Show more", async () => {
		const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
		try {
			mocks.conversation.mockReturnValue(history("A long story."));
			renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
			await choose("Show explanation");
			const text = screen.getByTestId("stand-explanation-text");
			expect(text).toHaveClass("max-h-56", "overflow-hidden");
			await userEvent.click(screen.getByRole("button", { name: "Show more" }));
			expect(text).toHaveClass("max-h-[60vh]", "overflow-y-auto");
			await userEvent.click(screen.getByRole("button", { name: "Show less" }));
			expect(text).toHaveClass("max-h-56");
		} finally {
			height.mockRestore();
		}
	});

	it("says that the explanation is loading", async () => {
		mocks.conversation.mockReturnValue({ isLoading: true });
		renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
		await choose("Show explanation");
		expect(screen.getByText("Loading explanation…")).toBeInTheDocument();
	});

	it("loads older history to reach the turn that explains the card", async () => {
		mocks.conversation.mockReturnValue({ hasOlder: true, snapshot: { turns: [], items: [] } });
		renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
		await choose("Show explanation");
		expect(mocks.loadOlder).toHaveBeenCalled();
		expect(screen.getByText("Loading explanation…")).toBeInTheDocument();
	});

	it.each([
		["the turn is not in the chat", { sourceTurnId: "turn-7" }, { snapshot: { turns: [], items: [] } }],
		["the chat cannot be read", { sourceTurnId: "turn-7" }, { unavailable: { code: "SESSION_MODE_MISMATCH", message: "" } }],
		["the card has no turn", {}, history("Unrelated.")],
	])("says so when %s, and still offers the chat", async (_case, over, conversation) => {
		mocks.conversation.mockReturnValue(conversation);
		renderCard(item(over));
		await choose("Show explanation");
		expect(screen.getByText("The explanation was not found. You can look for it in the chat.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open in chat" })).toBeInTheDocument();
		expect(mocks.loadOlder).not.toHaveBeenCalled();
	});

	it("opens the explanation in chat from the link under it", async () => {
		useUiStore.setState({ chatMessageFocusRequest: null });
		renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
		await openInChat();
		const target = { to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "mer", sessionId: "mer-1" } };
		expect(mocks.navigate).toHaveBeenLastCalledWith(target);
		const asked = { sessionId: "mer-1", turn: { turnId: "turn-7", at: "2026-11-30T11:55:00Z" } };
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject(asked);

		useUiStore.setState({ chatMessageFocusRequest: null });
		expect(mocks.navigate).toHaveBeenCalledTimes(1);
		await openInChat();
		expect(mocks.navigate).toHaveBeenCalledTimes(2);
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject(asked);
		// Looking at the explanation answers nothing.
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("opens a linked computer's chat on that computer", async () => {
		renderCard(item({ hostId: "studio" as StandItem["hostId"], sourceTurnId: "turn-2", sourceSessionId: "mer-1" }));
		await openInChat();
		expect(mocks.navigate).toHaveBeenLastCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "studio", projectId: "mer", sessionId: "mer-1" },
		});
		expect(useUiStore.getState().chatMessageFocusRequest?.sessionId).toBe(sessionUiKey("mer-1", "studio" as StandItem["hostId"]));
	});

	it("goes to the chat that explains a card now held by another orchestrator, or else by time", async () => {
		const first = renderCard(item({ sessionId: "mer-9", sourceSessionId: "mer-1", sourceTurnId: "turn-2" }));
		await openInChat();
		expect(useUiStore.getState().chatMessageFocusRequest?.sessionId).toBe("mer-1");
		first.unmount();

		// A card from before sources were recorded.
		renderCard(item({ sessionId: "mer-9" }));
		await openInChat();
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject({ sessionId: "mer-9", turn: { at: "2026-11-30T11:55:00Z" } });
		expect(useUiStore.getState().chatMessageFocusRequest?.turn?.turnId).toBeUndefined();
	});

	it("keeps a half-written reply when the card leaves the screen", async () => {
		const first = renderCard(item({ id: "kept-draft" }));
		await choose("Reply");
		await userEvent.type(screen.getByRole("textbox"), "Let me read first");
		await userEvent.click(screen.getByRole("button", { name: "Show explanation" }));
		first.unmount();

		renderCard(item({ id: "kept-draft" }));
		expect(screen.getByRole("textbox")).toHaveValue("Let me read first");
	});

	it("sends a pasted screenshot with the written reply, and drops one that is removed", async () => {
		renderCard(item());
		await choose("Reply");
		const box = screen.getByRole("textbox");
		await userEvent.type(box, "See the error");
		const png = new File(["one"], "one.png", { type: "image/png" });
		const jpg = new File(["two"], "two.jpg", { type: "image/jpeg" });
		fireEvent.paste(box, { clipboardData: { files: [png, jpg], getData: () => "" } });
		const list = await screen.findByRole("list", { name: "Pasted images" });
		await screen.findByRole("button", { name: "Remove two.jpg" });

		await userEvent.click(screen.getByRole("button", { name: "Remove two.jpg" }));
		expect(list.querySelectorAll("li")).toHaveLength(1);

		await userEvent.click(screen.getByRole("button", { name: "Send" }));
		expect(mocks.post).toHaveBeenCalledTimes(1);
		expect(mocks.post).toHaveBeenCalledWith(...answerRequest({
			kind: "text",
			text: "See the error",
			attachments: [{ mimeType: "image/png", data: btoa("one") }],
		}, "rev-1", { "X-AO-Command-Run-Key": "desktop-key", "X-AO-Attachment-Upload": "1" }));
	});

	it("does not send on Ctrl+Enter while a pasted screenshot is still being read", async () => {
		renderCard(item({ id: "shortcut" }));
		await choose("Reply");
		const box = screen.getByRole("textbox");
		await userEvent.type(box, "Words");
		fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "s.png", { type: "image/png" })], getData: () => "" } });
		fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
		expect(mocks.post).not.toHaveBeenCalled();
		await screen.findByRole("button", { name: "Remove s.png" });
		fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
		expect(mocks.post.mock.calls[0]![1].headers).toMatchObject({ "X-AO-Attachment-Upload": "1" });
	});

	it("drops a pasted screenshot when the reply is closed or the card leaves the screen", async () => {
		const first = renderCard(item({ id: "closed-shot" }));
		await choose("Reply");
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "gone.png", { type: "image/png" })], getData: () => "" } });
		await screen.findByRole("button", { name: "Remove gone.png" });
		await choose("Reply");
		await choose("Reply");
		expect(screen.queryByRole("button", { name: "Remove gone.png" })).toBeNull();

		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["y"], "left.png", { type: "image/png" })], getData: () => "" } });
		await screen.findByRole("button", { name: "Remove left.png" });
		first.unmount();
		renderCard(item({ id: "closed-shot" }));
		expect(screen.queryByRole("button", { name: "Remove left.png" })).toBeNull();
	});

	it("says so when a restored draft lost its pasted screenshot", async () => {
		const first = renderCard(item({ id: "lost-shot" }));
		await choose("Reply");
		await userEvent.type(screen.getByRole("textbox"), "See this");
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "lost.png", { type: "image/png" })], getData: () => "" } });
		await screen.findByRole("button", { name: "Remove lost.png" });
		first.unmount();

		renderCard(item({ id: "lost-shot" }));
		expect(screen.getByRole("textbox")).toHaveValue("See this");
		expect(screen.getByRole("alert")).toHaveTextContent("Paste it again");
		// Pasting it again, or removing it by hand, clears the notice.
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "again.png", { type: "image/png" })], getData: () => "" } });
		await screen.findByRole("button", { name: "Remove again.png" });
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("says so when navigation interrupts a screenshot that is still being read", async () => {
		const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(() => {});
		try {
			const first = renderCard(item({ id: "pending-lost" }));
			await choose("Reply");
			await userEvent.type(screen.getByRole("textbox"), "Words");
			fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "slow.png", { type: "image/png" })], getData: () => "" } });
			await waitFor(() => expect(read).toHaveBeenCalled());
			first.unmount();
			renderCard(item({ id: "pending-lost" }));
			expect(screen.getByRole("textbox")).toHaveValue("Words");
			expect(screen.getByRole("alert")).toHaveTextContent("Paste it again");
		} finally {
			read.mockRestore();
		}
	});

	it("drops a screenshot, finished or still being read, when the item is replaced", async () => {
		const card = renderCard(item({ id: "replaced-shot" }));
		await choose("Reply");
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "done.png", { type: "image/png" })], getData: () => "" } });
		await screen.findByRole("button", { name: "Remove done.png" });
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["y"], "old.png", { type: "image/png" })], getData: () => "" } });
		card.rerender(item({ id: "replaced-shot", revision: "rev-2" }));
		await choose("Reply");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("button", { name: /Remove (done|old)\.png/ })).toBeNull();
		expect(screen.queryByRole("list", { name: "Pasted images" })).toBeNull();
	});

	it("can send a pasted screenshot without words", async () => {
		renderCard(item());
		await choose("Reply");
		const send = screen.getByRole("button", { name: "Send" });
		expect(send).toBeDisabled();
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "s.png", { type: "image/png" })], getData: () => "" } });
		await waitFor(() => expect(send).toBeEnabled());
		await userEvent.click(send);
		expect(mocks.post).toHaveBeenCalledWith(...answerRequest({ kind: "text", text: "", attachments: [{ mimeType: "image/png", data: btoa("x") }] }, "rev-1", { "X-AO-Command-Run-Key": "desktop-key", "X-AO-Attachment-Upload": "1" }));
	});

	it("leaves a text paste alone and ignores files that are not images", async () => {
		renderCard(item({ id: "text-paste" }));
		await choose("Reply");
		const box = screen.getByRole("textbox");
		const text = new File(["note"], "notes.txt", { type: "text/plain" });
		// A file that is not an image is not claimed.
		const notClaimed = fireEvent.paste(box, { clipboardData: { files: [text], getData: () => "" } });
		expect(notClaimed).toBe(true);
		// An image copied together with text still pastes its text.
		const withText = fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "s.png", { type: "image/png" })], getData: () => "some words" } });
		expect(withText).toBe(true);
		await userEvent.click(box);
		await userEvent.paste("plain words");
		expect(box).toHaveValue("plain words");
		expect(screen.queryByText("notes.txt")).toBeNull();
	});

	it("shows the title, project and age, and the detail only once the card is opened", async () => {
		renderCard(item(), { showProject: true });
		expect(screen.getByTestId("stand-project")).toHaveTextContent("Mercury");
		expect(screen.getByTestId("stand-item")).toHaveTextContent("5m");
		expect(screen.getByTestId("stand-item")).not.toHaveTextContent("CI is green.");
		await expand();
		expect(screen.getByTestId("stand-details")).toHaveTextContent("CI is green.");
	});

	it("shows two buttons at most: the recommended option and the menu with the rest", async () => {
		renderCard(item({ command: "gh pr view 42", link: "https://github.com/o/r/pull/42" }));
		// The third is the title, which opens the card.
		expect(screen.getAllByRole("button")).toHaveLength(3);
		expect(screen.getByRole("button", { name: "Merge now" })).toHaveAttribute("data-recommended");
		await userEvent.click(screen.getByRole("button", { name: `More options: ${TITLE}` }));
		expect((await screen.findAllByRole("menuitem")).map((entry) => entry.textContent)).toEqual([
			"Wait", "Reply", "Done", "Copy command", "Open link", "Dismiss", "Show explanation",
		]);
	});

	it.each([
		["a command", { command: "gh auth login" }, "Copy command"],
		["a link", { link: "https://example.com" }, "Open link"],
		["information only", {}, "Dismiss"],
		["something to test", { category: "test" as const }, "Done"],
	])("takes the single primary action of an item with %s", (_name, over, label) => {
		renderCard(item({ options: [], ...over }));
		expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
	});

	it("says how many items a card stands for", () => {
		renderCard(item(), { copies: 2 });
		expect(screen.getByTestId("stand-meta")).toHaveTextContent("2×");
	});

	describe("an item nobody touched for three days", () => {
		const stale = (over: Partial<StandItem> = {}) => item({ updatedAt: "2026-11-27T11:00:00Z", ...over });

		it("asks whether it is still needed on an extra line, under its normal actions", () => {
			renderCard(stale());
			expect(screen.getByTestId("stand-item")).toHaveAttribute("data-stale");
			expect(screen.getByTestId("stand-stale")).toHaveTextContent("Still needed?");
			expect(screen.getByRole("button", { name: "Yes, keep" })).toBeEnabled();
			expect(screen.getByRole("button", { name: "Remove it" })).toBeEnabled();
			expect(screen.getByRole("button", { name: /More options/ })).toBeEnabled();
			expect(screen.getByRole("button", { name: "Merge now" })).toBeEnabled();
		});

		it.each(["Wait", "Done", "Reply"])("still offers %s in the menu", async (label) => {
			renderCard(stale({ id: `stale-${label}` }));
			await userEvent.click(screen.getByRole("button", { name: /More options/ }));
			expect(await screen.findByRole("menuitem", { name: label })).toBeInTheDocument();
		});

		it("keeps it in the app, without an error, on a linked computer whose build cannot keep an item", async () => {
			window.localStorage.clear();
			mocks.hostPost.mockImplementation((path: string) =>
				Promise.resolve(path.endsWith("/keep")
					? { error: { code: "ROUTE_NOT_FOUND", message: `POST ${path} has no handler` }, response: { status: 404 } }
					: { error: undefined }),
			);
			renderCard(stale({ hostId: "box" }));
			await userEvent.click(screen.getByRole("button", { name: "Yes, keep" }));
			await waitFor(() => expect(window.localStorage.getItem("ao.stand.keptLocally")).toContain("box:mer:merge-42:rev-1"));
			expect(screen.queryByRole("alert")).toBeNull();
			const remove = screen.getByRole("button", { name: "Remove it" });
			await waitFor(() => expect(remove).toBeEnabled());
			await userEvent.click(remove);
			await waitFor(() => expect(mocks.hostPost.mock.calls.at(-1)?.[0]).toBe("/api/v1/stand/projects/{projectId}/items/{itemId}/dismiss"));
			expect(screen.queryByRole("alert")).toBeNull();
			expect(mocks.post).not.toHaveBeenCalled();
		});

		it("is fresh again once the user kept it", () => {
			renderCard(stale({ keptAt: "2026-11-30T11:00:00Z" }));
			expect(screen.getByTestId("stand-item")).not.toHaveAttribute("data-stale");
			expect(screen.getByRole("button", { name: "Merge now" })).toBeEnabled();
		});

		it.each([
			["Yes, keep", "keep"],
			["Remove it", "dismiss"],
		])("%s asks the daemon to %s the version shown", async (label, action) => {
			renderCard(stale());
			await userEvent.click(screen.getByRole("button", { name: label }));
			await waitFor(() => expect(mocks.post.mock.calls).toEqual([[
				`/api/v1/stand/projects/{projectId}/items/{itemId}/${action}`,
				{ params: { path: { projectId: "mer", itemId: "merge-42" } }, headers: { "X-AO-Command-Run-Key": "desktop-key" }, body: { revision: "rev-1" } },
			]]));
		});

		it("is not asked about while it is set aside until a later date", () => {
			renderCard(stale({ category: "later", due: "2027-03-15" }));
			expect(screen.getByTestId("stand-item")).not.toHaveAttribute("data-stale");
			expect(screen.getByTestId("stand-meta")).toHaveTextContent("back on Mar 15, 2027");
		});
	});

	it("sends the picked option, Done and a written answer", async () => {
		renderCard(item());
		await choose("Wait");
		await choose("Done");
		await choose("Reply");
		await userEvent.type(screen.getByRole("textbox"), "  Tomorrow  ");
		await userEvent.click(screen.getByRole("button", { name: "Send" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
		expect(mocks.post.mock.calls).toEqual([
			answerRequest({ kind: "option", option: 1 }),
			answerRequest({ kind: "done" }),
			answerRequest({ kind: "text", text: "Tomorrow" }),
		]);
		expect(mocks.hostPost).not.toHaveBeenCalled();
	});

	// This computer's desktop key must never travel to another host, which knows
	// this one by its pairing.
	it("answers on the computer the item came from, without the local key", async () => {
		renderCard(item({ hostId: "box" }));
		await choose("Wait");
		await waitFor(() => expect(mocks.hostPost.mock.calls).toEqual([answerRequest({ kind: "option", option: 1 }, "rev-1", {})]));
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("asks to confirm before a --confirm item sends, and can be cancelled", async () => {
		renderCard(item({ confirm: true }));
		await userEvent.click(screen.getByRole("button", { name: /Merge now/ }));
		expect(screen.getByTestId("stand-confirm")).toHaveTextContent("Send “Merge now” to the orchestrator?");
		expect(mocks.post).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(mocks.post).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: /Merge now/ }));
		await userEvent.click(screen.getByRole("button", { name: "Yes, send" }));
		await waitFor(() => expect(mocks.post.mock.calls).toEqual([answerRequest({ kind: "option", option: 0 })]));
	});

	it("drops a pending confirmation when the item is replaced", async () => {
		const { rerender } = renderCard(item({ confirm: true }));
		await userEvent.click(screen.getByRole("button", { name: /Merge now/ }));
		rerender(item({ confirm: true, revision: "rev-2", options: [{ label: "Delete it", recommended: false }] }));
		expect(screen.queryByTestId("stand-confirm")).toBeNull();
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("never sends a reply written for the question an item had before", async () => {
		const { rerender } = renderCard(item());
		await choose("Reply");
		await userEvent.type(screen.getByRole("textbox"), "Yes, do it");
		rerender(item({ title: "Delete the production data?", revision: "rev-2" }));
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
		expect(screen.getByRole("alert")).toHaveTextContent("your reply was not sent");
		expect(mocks.post).not.toHaveBeenCalled();

		await choose("Reply");
		expect(screen.getByRole("textbox")).toHaveValue("");
		expect(screen.queryByRole("alert")).toBeNull();
		await userEvent.type(screen.getByRole("textbox"), "No");
		await userEvent.click(screen.getByRole("button", { name: "Send" }));
		await waitFor(() => expect(mocks.post.mock.calls).toEqual([answerRequest({ kind: "text", text: "No" }, "rev-2")]));
	});
	it("says why an answer was not sent and keeps the buttons", async () => {
		mocks.post.mockResolvedValue({ error: { code: "STAND_ITEM_CHANGED", message: "This item changed; read it again first" } });
		renderCard(item());
		await choose("Wait");
		expect(await screen.findByRole("alert")).toHaveTextContent("This item changed");
		await waitFor(() => expect(screen.getByRole("button", { name: "Merge now" })).toBeEnabled());
	});

	it("collapses an answered card to what was sent, without answer buttons", () => {
		const answered = item({ answer: "Merge now", answeredAt: "2026-11-30T11:58:00Z", command: "gh auth login" });
		renderCard(answered);
		expect(screen.getByTestId("stand-answered")).toHaveTextContent("Sent: Merge now");
		expect(screen.getByTestId("stand-item")).toHaveTextContent("Merge the invoice export?");
		expect(screen.getByTestId("stand-item")).not.toHaveTextContent("CI is green.");
		expect(screen.queryByTestId("stand-command")).toBeNull();
		expect(screen.queryByRole("button", { name: "Wait" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
		expect(screen.getByRole("button", { name: "Dismiss Merge the invoice export?" })).toBeEnabled();
		expect(standWaitingCount({ items: [answered], auto: [] })).toBe(0);
	});

	// The daemon keeps an unconfirmed answer, so the card offers no second send.
	it("says when an answer's delivery is not known, and still counts it as waiting", () => {
		const unconfirmed = item({ answer: "Wait", answeredAt: "2026-11-30T11:58:00Z", unconfirmed: true });
		renderCard(unconfirmed);
		expect(screen.getByTestId("stand-answered")).toHaveTextContent("Delivery not confirmed. Check the chat before sending it again.");
		expect(screen.queryByRole("button", { name: "Wait" })).toBeNull();
		expect(standWaitingCount({ items: [unconfirmed], auto: [] })).toBe(1);
	});

	it("dismisses the version shown, open or answered, without answering", async () => {
		const { rerender } = renderCard(item());
		await choose("Dismiss");
		rerender(item({ answer: "Wait", answeredAt: "2026-11-30T11:58:00Z", revision: "rev-2" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss Merge the invoice export?" })).toBeEnabled());
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Merge the invoice export?" }));
		const request = (revision: string) => [
			"/api/v1/stand/projects/{projectId}/items/{itemId}/dismiss",
			{ params: { path: { projectId: "mer", itemId: "merge-42" } }, headers: { "X-AO-Command-Run-Key": "desktop-key" }, body: { revision } },
		];
		await waitFor(() => expect(mocks.post.mock.calls).toEqual([request("rev-1"), request("rev-2")]));
	});

	// A new revision is a new open card.
	it("drops a choice made before the item was replaced", async () => {
		const { rerender } = renderCard(item({ answer: "Wait", answeredAt: "2026-11-30T11:58:00Z" }));
		rerender(item({ revision: "rev-2" }));
		expect(screen.queryByTestId("stand-answered")).toBeNull();
		expect(screen.getByRole("button", { name: "Merge now" })).toBeEnabled();
	});
	it("copies the command and opens a web link without running anything", async () => {
		renderCard(item({ command: "gh auth login", link: "https://github.com/o/r/pull/42" }));
		await expand();
		await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
		expect(mocks.writeText).toHaveBeenCalledWith("gh auth login");
		expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open link" })).toHaveAttribute("title", "https://github.com/o/r/pull/42");
		await choose("Open link");
		expect(mocks.openExternal).toHaveBeenCalledWith("https://github.com/o/r/pull/42");
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("opens an ao:// link inside the app", async () => {
		renderCard(item({ link: "ao://sessions/mer/mer-2" }));
		await expand();
		await userEvent.click(screen.getByRole("button", { name: "Open link" }));
		expect(mocks.openSessionLink).toHaveBeenCalledWith("ao://sessions/mer/mer-2");
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});

	it("offers no Done button on the notify-user question, which wants an answer", async () => {
		renderCard(item({ id: "waiting.mer-1", options: [] }));
		expect(screen.getByRole("button", { name: "Reply" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /More options/ }));
		expect(await screen.findByRole("menuitem", { name: "Dismiss" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Done" })).toBeNull();
	});
});
