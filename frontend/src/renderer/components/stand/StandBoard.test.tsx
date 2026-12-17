import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StandItem } from "../../lib/stand";
import { StandBoard } from "./StandBoard";

vi.mock("./StandItemCard", () => ({
	StandItemCard: ({ item, duplicates = [], highlighted }: { item: { id: string }; duplicates?: { props: { item: { id: string } } }[]; highlighted?: boolean }) => (
		<li data-testid="card">{[item.id, ...duplicates.map((other) => `+${other.props.item.id}`), highlighted ? "now" : ""].filter(Boolean).join("|")}</li>
	),
	ItemLink: () => null,
}));
vi.mock("./StandRows", () => ({
	StandAutoRow: () => <li />,
	StandOthersRow: ({ item }: { item: { id: string } }) => <li data-testid="others-row">{item.id}</li>,
}));

const NOW = new Date(2026, 11, 17, 12).getTime();
const item = (id: string, over: Partial<StandItem> = {}): StandItem => ({
	hostId: "local",
	projectId: "p",
	projectName: "P",
	sessionId: "o",
	id,
	group: "you",
	title: id,
	detail: "",
	who: "",
	link: "",
	options: [],
	command: "",
	confirm: false,
	answer: "",
	createdAt: new Date(NOW).toISOString(),
	updatedAt: new Date(NOW).toISOString(),
	revision: "r1",
	unconfirmed: false,
	...over,
});
const board = (items: StandItem[]) =>
	render(<StandBoard auto={[]} empty="Nothing" hostLabel={() => undefined} items={items} now={NOW} showProject={false} />);
const header = (section: string) => within(screen.getByTestId(`stand-section-${section}`)).getByRole("button");

describe("StandBoard", () => {
	beforeEach(() => window.localStorage.clear());

	it("shows one card to do now, then the sections in their fixed order", () => {
		board([
			item("info", { category: "info" }),
			item("later", { category: "later" }),
			item("do", { category: "do" }),
			item("test", { category: "test" }),
			item("decide-1", { category: "decide" }),
			item("decide-2", { category: "decide" }),
			item("ci", { group: "others" }),
		]);
		expect(within(screen.getByTestId("stand-now")).getByTestId("card")).toHaveTextContent("decide-1|now");
		expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
			"Decide1", "Test1", "Do yourself1", "Later1", "For info1", "Running elsewhere1",
		]);
	});

	it("starts with Later, For info and Running elsewhere folded", () => {
		board([item("do-1", { category: "do" }), item("do-2", { category: "do" }), item("later", { category: "later" }), item("info", { category: "info" }), item("ci", { group: "others" })]);
		expect(header("do")).toHaveAttribute("aria-expanded", "true");
		for (const section of ["later", "info", "others"]) expect(header(section)).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByTestId("others-row")).toBeNull();
	});

	it("remembers what was folded and unfolded", () => {
		const items = [item("do-1", { category: "do" }), item("do-2", { category: "do" }), item("ci", { group: "others" })];
		const first = board(items);
		fireEvent.click(header("do"));
		fireEvent.click(header("others"));
		first.unmount();
		board(items);
		expect(header("do")).toHaveAttribute("aria-expanded", "false");
		expect(header("others")).toHaveAttribute("aria-expanded", "true");
	});

	it("hides empty sections, and says so when nothing waits", () => {
		board([]);
		expect(screen.queryAllByRole("button")).toHaveLength(0);
		expect(screen.getByTestId("stand-empty-you")).toHaveTextContent("Nothing");
	});

	it("shows duplicates once", () => {
		board([item("a", { category: "decide", title: "Merge?" }), item("b", { category: "decide", title: "merge" })]);
		expect(screen.getAllByTestId("card").map((card) => card.textContent)).toEqual(["a|+b|now"]);
		expect(screen.queryByTestId("stand-section-decide")).toBeNull();
	});

	it("leaves a dated item out of the Later count and names the next date", () => {
		board([
			item("someday", { category: "later" }),
			item("plan", { category: "later", due: "2027-03-15" }),
			item("soon", { category: "later", due: "2026-12-19" }),
		]);
		expect(header("later")).toHaveTextContent("Later2next: Mar 15, 2027");
	});
});
