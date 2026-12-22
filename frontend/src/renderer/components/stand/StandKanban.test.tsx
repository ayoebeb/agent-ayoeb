import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StandAutoItem, StandItem } from "../../lib/stand";
import { StandKanban } from "./StandKanban";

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
	return {
		...original,
		aoBridge: { ...original.aoBridge, clipboard: { writeText: () => Promise.resolve() }, commandRuns: { key: () => Promise.resolve("desktop-key") } },
	};
});
vi.mock("../../lib/use-session-link-navigation", () => ({ useSessionLinkNavigation: () => vi.fn() }));
vi.mock("./StandExplanation", () => ({
	StandExplanation: ({ item }: { item: { title: string } }) => <div data-testid="stand-explanation">Explanation of {item.title}</div>,
}));

const NOW = Date.parse("2026-12-21T12:00:00Z");
const DAY = 86_400_000;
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
	options: [],
	command: "",
	confirm: false,
	answer: "",
	createdAt: new Date(NOW - 1000).toISOString(),
	updatedAt: new Date(NOW - 1000).toISOString(),
	revision: "r1",
	unconfirmed: false,
	...over,
});
const derived = (key: string, over: Partial<StandAutoItem> = {}) =>
	({ hostId: "local", kind: "autopilot_parked", group: "you", key, projectId: "p", projectName: "Mercury", sessionId: "o", title: key, detail: "", who: "", status: "", review: "", ...over }) as StandAutoItem;

function board(items: StandItem[], auto: StandAutoItem[] = [], props: { defaultProjectKey?: string } = {}) {
	const client = new QueryClient();
	const view = (next: StandItem[]) => (
		<QueryClientProvider client={client}>
			<StandKanban auto={auto} hostLabel={() => undefined} items={next} now={NOW} {...props} />
		</QueryClientProvider>
	);
	const result = render(view(items));
	return (next: StandItem[]) => result.rerender(view(next));
}
/** A card is opened by its button, not by the list item around it. */
const open = (card: HTMLElement) => userEvent.click(within(card).getByRole("button"));
const column = (name: string) => within(screen.getByTestId(`stand-column-${name}`));
const titles = (name: string) => column(name).queryAllByTestId("stand-card").map((card) => card.getAttribute("data-item-id"));

describe("StandKanban", () => {
	beforeEach(() => {
		window.localStorage.clear();
		mocks.post.mockReset().mockResolvedValue({ error: undefined });
	});

	it("lays the Stand out in Decide, Test, Do yourself, Waiting on others and Later, with their counts", () => {
		board([
			item("decide-1"),
			item("decide-2"),
			item("test-1", { category: "test" }),
			item("do-1", { category: "do" }),
			item("ci", { group: "others" }),
			item("later-1", { category: "later" }),
		]);
		expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
			"Decide2",
			"Test1",
			"Do yourself1",
			"Waiting on others1",
			"Later1",
		]);
		expect(titles("decide")).toEqual(["decide-1", "decide-2"]);
		expect(titles("test")).toEqual(["test-1"]);
		expect(titles("do")).toEqual(["do-1"]);
		expect(titles("others")).toEqual(["ci"]);
		expect(titles("later")).toEqual(["later-1"]);
	});

	it("shows info items as one thin bar, not as cards, each dismissible", async () => {
		board([item("decide-1"), item("Disk is filling up", { category: "info" })]);
		const bar = screen.getByTestId("stand-info-bar");
		expect(bar).toHaveTextContent("Info:");
		expect(within(bar).getByText("Disk is filling up")).toBeInTheDocument();
		expect(screen.getAllByTestId("stand-card")).toHaveLength(1);

		await userEvent.click(screen.getByRole("button", { name: "Remove info: Disk is filling up" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
		expect(mocks.post.mock.calls[0]![0]).toBe("/api/v1/stand/projects/{projectId}/items/{itemId}/dismiss");
	});

	it("filters by project with chips, and starts on the board's own project", async () => {
		const items = [item("mercury-decide"), item("venus-decide", { projectId: "v", projectName: "Venus" })];
		const refresh = board(items, [], { defaultProjectKey: "local:v" });
		expect(titles("decide")).toEqual(["venus-decide"]);
		expect(screen.getByRole("button", { name: "Venus" })).toHaveAttribute("aria-pressed", "true");

		await userEvent.click(screen.getByRole("button", { name: "All projects" }));
		expect(titles("decide")).toEqual(["mercury-decide", "venus-decide"]);
		expect(within(screen.getAllByTestId("stand-card")[0]!).getByTestId("stand-card-project")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Mercury" }));
		expect(titles("decide")).toEqual(["mercury-decide"]);
		expect(screen.queryByTestId("stand-card-project")).toBeNull();
		refresh(items);
	});

	it("falls back to all projects when the board's own project has nothing on the Stand", () => {
		board([item("mercury-decide"), item("venus-decide", { projectId: "v", projectName: "Venus" })], [], { defaultProjectKey: "local:none" });
		expect(titles("decide")).toHaveLength(2);
		expect(screen.getByRole("button", { name: "All projects" })).toHaveAttribute("aria-pressed", "true");
	});

	it("marks only the most important item with DO NOW", () => {
		board([item("first"), item("second"), item("test-1", { category: "test" })]);
		const marked = screen.getAllByTestId("stand-card").filter((card) => within(card).queryByTestId("stand-card-now"));
		expect(marked).toHaveLength(1);
		expect(marked[0]).toHaveAttribute("data-item-id", "first");
		expect(marked[0]).toHaveTextContent("DO NOW");
	});

	it("shows the title, the primary action as a pill, and dims a card nobody touched for days", () => {
		board([
			item("fresh", { options: [{ label: "Merge", recommended: true }, { label: "Wait", recommended: false }], who: "Mercury bot" }),
			item("old", { category: "do", updatedAt: new Date(NOW - 7 * DAY).toISOString() }),
		]);
		const fresh = screen.getAllByTestId("stand-card").find((card) => card.dataset.itemId === "fresh")!;
		expect(within(fresh).getByTestId("stand-card-pill")).toHaveTextContent("Merge");
		expect(fresh).toHaveTextContent("Mercury bot");
		const old = screen.getAllByTestId("stand-card").find((card) => card.dataset.itemId === "old")!;
		expect(old).toHaveAttribute("data-stale", "true");
		expect(within(old).getByTestId("stand-card-stale")).toHaveTextContent("7 days quiet, still needed?");
		expect(within(old).queryByTestId("stand-card-pill")).toBeNull();
	});

	it("opens a right-hand panel with every action as a button, the recommended one first, and the explanation inline", async () => {
		board([
			item("Merge it?", {
				options: [{ label: "Wait", recommended: false }, { label: "Merge now", recommended: true }],
				command: "git merge x",
				link: "https://example.test/pr/1",
				detail: "It passed review.",
			}),
		]);
		expect(screen.queryByTestId("stand-detail")).toBeNull();
		await open(screen.getByTestId("stand-card"));
		const panel = within(screen.getByTestId("stand-detail"));
		expect(panel.getByTestId("stand-detail-title")).toHaveTextContent("Merge it?");
		expect(panel.getByText("What you need to do")).toBeInTheDocument();
		const actions = within(panel.getByTestId("stand-actions")).getAllByRole("button");
		expect(actions.map((button) => button.textContent)).toEqual(["Merge now", "Wait", "Reply", "Done", "Copy command", "Open link", "Dismiss"]);
		expect(actions[0]).toHaveAttribute("data-recommended");
		expect(panel.getByText("It passed review.")).toBeInTheDocument();
		expect(panel.getByTestId("stand-explanation")).toHaveTextContent("Explanation of Merge it?");
		expect(panel.queryByRole("button", { name: "Show explanation" })).toBeNull();
	});

	it("closes the panel with its close button and with Esc", async () => {
		board([item("one"), item("two")]);
		await open(screen.getAllByTestId("stand-card")[0]!);
		await userEvent.click(screen.getByRole("button", { name: "Close details" }));
		expect(screen.queryByTestId("stand-detail")).toBeNull();

		await open(screen.getAllByTestId("stand-card")[1]!);
		expect(screen.getByTestId("stand-detail")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByTestId("stand-detail")).toBeNull();
	});

	it("does not close the panel on Esc while the user types a reply, and keeps the text", async () => {
		board([item("Ship today?", { id: "waiting.esc" })]);
		await open(screen.getByTestId("stand-card"));
		await userEvent.click(within(screen.getByTestId("stand-actions")).getByRole("button", { name: "Reply" }));
		const box = await screen.findByRole("textbox");
		await userEvent.type(box, "half a reply{Escape}");
		expect(screen.getByTestId("stand-detail")).toBeInTheDocument();
		expect(screen.getByRole("textbox")).toHaveValue("half a reply");
		// Outside a field, Esc still closes it.
		await userEvent.click(screen.getByTestId("stand-detail-title"));
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByTestId("stand-detail")).toBeNull();
	});

	it("sends an option from the panel and records it as done this week", async () => {
		board([item("Merge it?", { options: [{ label: "Merge now", recommended: true }] })]);
		expect(screen.getByTestId("stand-done-week")).toHaveTextContent("Done this week: 0");
		await open(screen.getByTestId("stand-card"));
		await userEvent.click(within(screen.getByTestId("stand-actions")).getByRole("button", { name: "Merge now" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
		expect(mocks.post.mock.calls[0]![1].body).toMatchObject({ kind: "option", option: 0, revision: "r1" });
		expect(JSON.parse(window.localStorage.getItem("ao.stand.done-log") ?? "{}")).toHaveProperty(["local:p:Merge it?:r1"]);
	});

	it("takes a reply of 20,000 characters: the box has no limit and the whole text is sent", async () => {
		board([item("Ship today?", { id: "waiting.o", sessionId: "o" })]);
		await open(screen.getByTestId("stand-card"));
		await userEvent.click(within(screen.getByTestId("stand-actions")).getByRole("button", { name: "Reply" }));
		const box = await screen.findByRole("textbox");
		expect(box).not.toHaveAttribute("maxlength");
		const long = "word ".repeat(4000);
		fireEvent.change(box, { target: { value: long } });
		expect((box as HTMLTextAreaElement).value).toHaveLength(20_000);
		await userEvent.click(screen.getByRole("button", { name: "Send" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
		const body = mocks.post.mock.calls[0]![1].body as { kind: string; text: string };
		expect(body.kind).toBe("text");
		expect(body.text).toBe(long.trim());
		expect(body.text.length).toBe(19_999);
	});

	it("keeps pasting an image into a reply working inside the panel", async () => {
		board([item("Ship today?", { id: "waiting.o" })]);
		await open(screen.getByTestId("stand-card"));
		await userEvent.click(within(screen.getByTestId("stand-actions")).getByRole("button", { name: "Reply" }));
		const box = await screen.findByRole("textbox");
		fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "shot.png", { type: "image/png" })], getData: () => "" } });
		expect(await screen.findByRole("button", { name: "Remove shot.png" })).toBeInTheDocument();
	});

	it("keeps a card in its column while a reply is open on it, and lets it move afterwards", async () => {
		const first = item("first", { options: [{ label: "Yes", recommended: true }] });
		const refresh = board([first]);
		await open(screen.getByTestId("stand-card"));
		await userEvent.click(within(screen.getByTestId("stand-actions")).getByRole("button", { name: "Reply" }));
		await userEvent.type(await screen.findByRole("textbox"), "half a reply");

		refresh([{ ...first, category: "test" }, item("newer")]);
		expect(titles("decide")).toEqual(["first", "newer"]);
		expect(titles("test")).toEqual([]);
		expect(screen.getByRole("textbox")).toHaveValue("half a reply");
		expect(screen.getByTestId("stand-detail")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Close details" }));
		expect(titles("test")).toEqual(["first"]);
		expect(titles("decide")).toEqual(["newer"]);
	});

	it("never groups decisions, but shows the same thing to do once, with the others reachable from its panel", async () => {
		board([
			item("d1", { title: "Merge it?" }),
			item("d2", { title: "Merge it?" }),
			item("t1", { category: "test", title: "Try it", projectName: "Mercury" }),
			item("t2", { category: "test", title: "Try it", projectName: "Mercury" }),
		]);
		expect(titles("decide")).toHaveLength(2);
		expect(titles("test")).toHaveLength(1);
		expect(within(screen.getAllByTestId("stand-card").find((card) => card.dataset.column === "test")!).getByText(/2×/)).toBeInTheDocument();
		await open(screen.getAllByTestId("stand-card").find((card) => card.dataset.column === "test")!);
		expect(screen.getByTestId("stand-detail-copies")).toHaveTextContent("1 more like this is open");
	});

	it("opens a card of what waits on others with a link and Dismiss only, no way to answer it", async () => {
		board([item("Store review", { group: "others", who: "Apple", link: "https://store.test/review" })]);
		await open(screen.getByTestId("stand-card"));
		const actions = within(screen.getByTestId("stand-actions")).getAllByRole("button");
		expect(actions.map((button) => button.textContent)).toEqual(["Open link", "Dismiss"]);
	});

	it("shows the derived decisions (an approval, a question) in the Decide column", () => {
		board([], [derived("park-1", { title: "Buy the licence" }), derived("w", { group: "others", kind: "worker", status: "working", title: "Busy worker" })]);
		expect(column("decide").getByTestId("stand-auto-row")).toHaveTextContent("Parked by Autonomous");
		expect(column("others").getByTestId("stand-auto-row")).toHaveTextContent("Busy worker");
		expect(screen.getByRole("heading", { name: /Decide/ })).toHaveTextContent("Decide1");
	});

	it("marks a working Autonomous run in Others and a parked one in Decide, worded like the top bar", () => {
		board([], [
			derived("ap-1", { kind: "autonomous", group: "others", title: "Make the importer faster", detail: "3/30" }),
			derived("ap-2", { kind: "autonomous", group: "you", title: "Ship the shop", detail: "parked" }),
		]);
		expect(column("others").getByTestId("stand-auto-row")).toHaveTextContent("Make the importer faster");
		expect(column("others").getByTestId("stand-auto-row")).toHaveTextContent("Autonomous on · 3 of 30");
		expect(column("decide").getByTestId("stand-auto-row")).toHaveTextContent("Ship the shop");
		expect(column("decide").getByTestId("stand-auto-row")).toHaveTextContent("needs you");
	});

	it("counts an item finished earlier this week in the footer", () => {
		window.localStorage.setItem("ao.stand.done-log", JSON.stringify({ "local:p:gone:r1": NOW - 2 * DAY, "local:p:older:r1": NOW - 9 * DAY }));
		board([item("sent", { answeredAt: new Date(NOW - 60_000).toISOString(), answer: "Yes" })]);
		expect(screen.getByTestId("stand-done-week")).toHaveTextContent("Done this week: 2");
	});

	it("says there is nothing when nothing is on the Stand", () => {
		board([]);
		expect(screen.getByTestId("stand-empty")).toHaveTextContent("Nothing right now.");
	});
});
