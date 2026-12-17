import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StandItem } from "../../lib/stand";
import { StandBoard } from "./StandBoard";

// The real cards: what a refresh must not take from the user lives in them.
const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(),
}));
vi.mock("../../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/api-client")>()),
	apiClient: { POST: mocks.post },
}));
vi.mock("../../lib/bridge", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../lib/bridge")>();
	return { ...original, aoBridge: { ...original.aoBridge, commandRuns: { key: () => Promise.resolve("desktop-key") } } };
});
vi.mock("../../lib/use-session-link-navigation", () => ({ useSessionLinkNavigation: () => vi.fn() }));

const NOW = Date.parse("2026-12-17T12:00:00Z");
const item = (id: string, over: Partial<StandItem> = {}): StandItem => ({
	hostId: "local",
	projectId: "p",
	projectName: "Mercury",
	sessionId: "o",
	id,
	group: "you",
	category: "decide",
	title: id,
	detail: "",
	who: "",
	link: "",
	options: [{ label: "Yes", recommended: true }],
	command: "",
	confirm: false,
	answer: "",
	createdAt: "2026-12-17T11:00:00Z",
	updatedAt: "2026-12-17T11:00:00Z",
	revision: "r1",
	unconfirmed: false,
	...over,
});

function board(items: StandItem[]) {
	const client = new QueryClient();
	const view = (next: StandItem[]) => (
		<QueryClientProvider client={client}>
			<StandBoard auto={[]} empty={null} hostLabel={() => undefined} items={next} now={NOW} showProject={false} />
		</QueryClientProvider>
	);
	const result = render(view(items));
	return (next: StandItem[]) => result.rerender(view(next));
}

async function reply(title: string) {
	await userEvent.click(screen.getByRole("button", { name: `More options: ${title}` }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "Reply" }));
	return screen.findByRole("textbox");
}
const paste = (box: HTMLElement) =>
	fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "shot.png", { type: "image/png" })], getData: () => "" } });

describe("StandBoard, while the user is busy with a card", () => {
	beforeEach(() => {
		window.localStorage.clear();
		mocks.post.mockReset().mockResolvedValue({ error: undefined });
	});

	it("keeps a reply and its screenshot under Do now when a newer decision arrives", async () => {
		const first = item("first");
		const refresh = board([first]);
		const box = await reply("first");
		await userEvent.type(box, "See this");
		paste(box);
		await screen.findByRole("button", { name: "Remove shot.png" });

		refresh([item("newer"), first]);
		const now = within(screen.getByTestId("stand-now"));
		expect(now.getByRole("textbox")).toBe(box);
		expect(box).toHaveValue("See this");
		expect(now.getByRole("button", { name: "Remove shot.png" })).toBeInTheDocument();
		expect(within(screen.getByTestId("stand-section-decide")).getByText("newer")).toBeInTheDocument();
	});

	it("keeps a confirmation open when a newer decision arrives, and lets the card move once it is cancelled", async () => {
		const first = item("first", { confirm: true });
		const refresh = board([first]);
		await userEvent.click(screen.getByRole("button", { name: "Yes" }));
		const confirm = screen.getByTestId("stand-confirm");

		refresh([item("newer"), first]);
		expect(within(screen.getByTestId("stand-now")).getByTestId("stand-confirm")).toBe(confirm);
		expect(mocks.post).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(within(screen.getByTestId("stand-now")).queryByText("first")).toBeNull());
		expect(within(screen.getByTestId("stand-now")).getByText("newer")).toBeInTheDocument();
		expect(within(screen.getByTestId("stand-section-decide")).getByText("first")).toBeInTheDocument();
	});

	it("keeps a confirmation open when its item is filed under another section", async () => {
		const top = item("top");
		const other = item("other", { category: "do", confirm: true });
		const refresh = board([top, other]);
		await userEvent.click(within(screen.getByTestId("stand-section-do")).getByRole("button", { name: "Yes" }));
		const confirm = screen.getByTestId("stand-confirm");

		refresh([top, { ...other, category: "later" }]);
		expect(within(screen.getByTestId("stand-section-do")).getByTestId("stand-confirm")).toBe(confirm);
	});

	it("keeps an open reply on screen when a newer item with the same title groups it", async () => {
		const top = item("top");
		const older = item("older", { category: "do", title: "Restart the app" });
		const refresh = board([top, older]);
		const box = await reply("Restart the app");
		await userEvent.type(box, "Which one?");

		refresh([top, item("newest", { category: "do", title: "Restart the app" }), older]);
		const section = within(screen.getByTestId("stand-section-do"));
		expect(section.getByRole("textbox")).toBe(box);
		expect(box).toHaveValue("Which one?");
		expect(section.getAllByTestId("stand-item").map((card) => card.dataset.itemId)).toEqual(["newest", "older"]);
	});

	it("keeps an open explanation under Do now when a newer decision arrives, and lets the card move once it is hidden", async () => {
		const first = item("first");
		const refresh = board([first]);
		await userEvent.click(screen.getByRole("button", { name: "More options: first" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Show explanation" }));
		const explanation = screen.getByTestId("stand-explanation");

		refresh([item("newer"), first]);
		expect(within(screen.getByTestId("stand-now")).getByTestId("stand-explanation")).toBe(explanation);

		await userEvent.click(screen.getByRole("button", { name: "Hide explanation" }));
		const ids = (testId: string) => within(screen.getByTestId(testId)).getAllByTestId("stand-item").map((card) => card.dataset.itemId);
		await waitFor(() => expect(ids("stand-now")).toEqual(["newer"]));
		expect(ids("stand-section-decide")).toEqual(["first"]);
	});

	it("keeps an open explanation on screen when a newer item with the same title groups it", async () => {
		const top = item("top");
		const older = item("older-read", { category: "do", title: "Restart the app" });
		const refresh = board([top, older]);
		await userEvent.click(screen.getByRole("button", { name: "More options: Restart the app" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Show explanation" }));
		const explanation = screen.getByTestId("stand-explanation");

		refresh([top, item("newest", { category: "do", title: "Restart the app" }), older]);
		expect(within(screen.getByTestId("stand-section-do")).getByTestId("stand-explanation")).toBe(explanation);
	});

	it("answers a grouped item on its own project", async () => {
		const top = item("top");
		const refresh = board([top]);
		refresh([top, item("here", { category: "do", title: "Sign in" }), item("there", { category: "do", title: "Sign in", projectId: "venus", revision: "r9" })]);
		const section = within(screen.getByTestId("stand-section-do"));
		expect(section.getAllByTestId("stand-item")).toHaveLength(1);
		await userEvent.click(section.getByRole("button", { name: /^Sign in/, expanded: false }));
		const grouped = section.getAllByTestId("stand-item")[1]!;
		await userEvent.click(within(grouped).getByRole("button", { name: "Yes" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
		expect(mocks.post.mock.calls[0]![1]).toMatchObject({ params: { path: { projectId: "venus", itemId: "there" } }, body: { revision: "r9" } });
	});
});
