import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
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

/** Picks one entry of the card's "more options" menu. */
async function choose(label: string) {
	const trigger = screen.getByRole("button", { name: /^More options: / });
	await waitFor(() => expect(trigger).toBeEnabled());
	await userEvent.click(trigger);
	await userEvent.click(await screen.findByRole("menuitem", { name: label }));
	await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

/** Opens the card, which shows its explanation text, command and link. */
const expand = () => userEvent.click(screen.getByRole("button", { name: /^Merge the invoice export\?/, expanded: false }));

function renderCard(value: StandItem, props: { showProject?: boolean; duplicates?: ReactElement[] } = {}) {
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
		mocks.post.mockResolvedValue({ error: undefined });
		mocks.hostPost.mockResolvedValue({ error: undefined });
		mocks.writeText.mockResolvedValue(undefined);
		mocks.key.mockResolvedValue("desktop-key");
	});

	it("opens the explanation in chat from the menu and from the opened card", async () => {
		useUiStore.setState({ chatMessageFocusRequest: null });
		renderCard(item({ sourceSessionId: "mer-1", sourceTurnId: "turn-7" }));
		await choose("Open explanation in chat");
		const target = { to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "mer", sessionId: "mer-1" } };
		expect(mocks.navigate).toHaveBeenLastCalledWith(target);
		const asked = { sessionId: "mer-1", turn: { turnId: "turn-7", at: "2026-11-30T11:55:00Z" } };
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject(asked);

		useUiStore.setState({ chatMessageFocusRequest: null });
		await expand();
		expect(mocks.navigate).toHaveBeenCalledTimes(1);
		await userEvent.click(screen.getByRole("button", { name: "Open explanation in chat" }));
		expect(mocks.navigate).toHaveBeenCalledTimes(2);
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject(asked);
		// Looking at the explanation answers nothing.
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("opens a linked computer's chat on that computer", async () => {
		renderCard(item({ hostId: "studio" as StandItem["hostId"], sourceTurnId: "turn-2", sourceSessionId: "mer-1" }));
		await choose("Open explanation in chat");
		expect(mocks.navigate).toHaveBeenLastCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "studio", projectId: "mer", sessionId: "mer-1" },
		});
		expect(useUiStore.getState().chatMessageFocusRequest?.sessionId).toBe(sessionUiKey("mer-1", "studio" as StandItem["hostId"]));
	});

	it("goes to the chat that explains a card now held by another orchestrator, or else by time", async () => {
		const first = renderCard(item({ sessionId: "mer-9", sourceSessionId: "mer-1", sourceTurnId: "turn-2" }));
		await choose("Open explanation in chat");
		expect(useUiStore.getState().chatMessageFocusRequest?.sessionId).toBe("mer-1");
		first.unmount();

		// A card from before sources were recorded.
		renderCard(item({ sessionId: "mer-9" }));
		await choose("Open explanation in chat");
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject({ sessionId: "mer-9", turn: { at: "2026-11-30T11:55:00Z" } });
		expect(useUiStore.getState().chatMessageFocusRequest?.turn?.turnId).toBeUndefined();
	});

	it("keeps a half-written reply when the card leaves the screen", async () => {
		const first = renderCard(item({ id: "kept-draft" }));
		await choose("Reply");
		await userEvent.type(screen.getByRole("textbox"), "Let me read first");
		await userEvent.click(screen.getByRole("button", { name: "Open explanation in chat" }));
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
			"Wait", "Reply", "Done", "Copy command", "Open link", "Dismiss", "Open explanation in chat",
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

	it("says how many items a card stands for, and lets each of them be answered", async () => {
		const other = item({ id: "merge-venus", projectId: "venus", projectName: "Venus", revision: "rev-9" });
		renderCard(item(), { duplicates: [<StandItemCard item={other} key="other" now={NOW} showProject />] });
		expect(screen.getByTestId("stand-meta")).toHaveTextContent("2×");
		expect(screen.queryByTestId("stand-duplicates")).toBeNull();

		await userEvent.click(screen.getAllByRole("button", { name: /^Merge the invoice export\?/, expanded: false })[0]!);
		const inside = within(screen.getByTestId("stand-duplicates"));
		expect(inside.getByTestId("stand-project")).toHaveTextContent("Venus");
		await userEvent.click(inside.getByRole("button", { name: "Merge now" }));
		await waitFor(() => expect(mocks.post.mock.calls).toEqual([[
			"/api/v1/stand/projects/{projectId}/items/{itemId}/answer",
			{ params: { path: { projectId: "venus", itemId: "merge-venus" } }, headers: { "X-AO-Command-Run-Key": "desktop-key" }, body: { kind: "option", option: 0, revision: "rev-9" } },
		]]));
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

		it("can be answered on a linked computer whose build cannot keep an item", async () => {
			mocks.hostPost.mockImplementation((path: string) =>
				Promise.resolve(path.endsWith("/keep") ? { error: { code: "ROUTE_NOT_FOUND", message: "no such route" } } : { error: undefined }),
			);
			renderCard(stale({ hostId: "box" }));
			await userEvent.click(screen.getByRole("button", { name: "Yes, keep" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("no such route");
			await choose("Wait");
			await waitFor(() => expect(mocks.hostPost).toHaveBeenLastCalledWith(...answerRequest({ kind: "option", option: 1 }, "rev-1", {})));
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
		await userEvent.click(screen.getByRole("button", { name: /github\.com/ }));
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
