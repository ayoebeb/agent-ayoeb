import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HomeStand } from "./HomeStand";

const mocks = vi.hoisted(() => ({
	stand: { items: [] as unknown[], auto: [] as unknown[], isPending: false, isError: false },
	scopes: [] as unknown[],
	waiting: [] as unknown[],
	pending: {} as Record<string, unknown>,
	resolve: vi.fn(),
}));

vi.mock("../../hooks/useCrew", () => ({
	crewConversationQueryKey: (id: string) => ["crew-conversation", id],
	usePendingRequest: (id: string) => mocks.pending[id],
}));
vi.mock("../../hooks/useConversation", () => ({ useConversationCommands: () => ({ resolveAsync: mocks.resolve }) }));

vi.mock("../../hooks/useStand", () => ({
	useStand: (scope: unknown) => {
		mocks.scopes.push(scope);
		return mocks.stand;
	},
}));
vi.mock("../../hooks/useOrchestratorWaiting", () => ({ useOrchestratorWaiting: () => ({ waiting: mocks.waiting }) }));
vi.mock("../../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/host-clients")>()),
	labelForHost: () => "Studio Mac",
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(),
}));
vi.mock("./StandItemCard", () => ({
	StandItemCard: ({ item, hostLabel, showProject }: { item: { title: string }; hostLabel?: string; showProject?: boolean }) => (
		<li data-testid="card">{[item.title, hostLabel, showProject ? "project" : ""].filter(Boolean).join("|")}</li>
	),
	ItemLink: () => null,
}));

const card = (id: string, over: object = {}) => ({ hostId: "local", projectId: "mer", sessionId: "o-1", id, group: "you", category: "decide", title: id, link: "", command: "", options: [], updatedAt: new Date().toISOString(), ...over });
const wait = (projectId: string, sessionId: string, hostId = "local") => ({
	notificationId: `n-${projectId}`,
	projectId,
	sessionId,
	hostId,
	question: "Merge?",
	title: `${projectId}: orchestrator is waiting for you`,
});

describe("HomeStand", () => {
	beforeEach(() => {
		window.localStorage.clear();
		mocks.stand = { items: [], auto: [], isPending: false, isError: false };
		mocks.scopes.length = 0;
		mocks.waiting = [];
		mocks.pending = {};
		mocks.resolve.mockReset().mockResolvedValue(undefined);
	});

	it("reads every project and computer and says when nothing waits", () => {
		render(<HomeStand showEmpty />);
		expect(mocks.scopes.at(-1)).toEqual({ kind: "all" });
		expect(screen.getByRole("heading")).toHaveTextContent("Waiting on you");
		expect(screen.getByTestId("home-stand-empty")).toHaveTextContent("Nothing right now.");
	});

	it("stays out of the way on a first run with nothing waiting", () => {
		const { container } = render(<HomeStand showEmpty={false} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("shows what waits on the user only, naming the linked computer", () => {
		mocks.stand.items = [card("Merge it?"), card("Remote one", { hostId: "box" }), card("CI run", { group: "others" })];
		mocks.stand.auto = [
			{ hostId: "local", kind: "autopilot_parked", group: "you", key: "e", projectId: "mer", projectName: "Mercury", sessionId: "o-1", title: "Buy it", detail: "", who: "", status: "", review: "" },
			{ hostId: "local", kind: "worker", group: "others", key: "w", projectId: "mer", sessionId: "w", title: "Busy worker", detail: "", who: "", status: "working", review: "" },
		];
		render(<HomeStand showEmpty />);
		expect(screen.getAllByTestId("card").map((element) => element.textContent)).toEqual(["Merge it?|project", "Remote one|Studio Mac|project"]);
		expect(screen.getByTestId("stand-auto-row")).toHaveTextContent("Buy it");
		expect(screen.queryByText("Busy worker")).toBeNull();
		expect(screen.queryByTestId("home-stand-empty")).toBeNull();
	});

	it("keeps the waiting line only for a wait without its own question card", () => {
		// The decision card of venus's orchestrator is not its question.
		mocks.stand.items = [card("waiting.o-1"), card("Merge it?", { sessionId: "o-2", hostId: "box" })];
		mocks.waiting = [wait("mer", "o-1"), wait("venus", "o-2", "box")];
		render(<HomeStand showEmpty />);
		expect(screen.getByTestId("home-waiting-line")).toHaveTextContent("venus: orchestrator is waiting for you");
	});

	// The wait stays open until its orchestrator closes it; the answered question
	// card must not bring the line back.
	it("does not announce a wait again right after its question card was answered", () => {
		const answered = { answeredAt: "2026-11-30T11:58:00Z", unconfirmed: false };
		mocks.stand.items = [card("waiting.o-1", answered), card("Merge it?", { ...answered, sessionId: "o-2", hostId: "box" })];
		mocks.waiting = [wait("mer", "o-1"), wait("venus", "o-2", "box")];
		render(<HomeStand showEmpty />);
		expect(screen.getAllByTestId("card")).toHaveLength(2);
		expect(screen.getByTestId("home-waiting-line")).toHaveTextContent("venus: orchestrator is waiting for you");
		expect(screen.getByTestId("home-waiting-line")).not.toHaveTextContent("2 orchestrators");
	});

	it("answers a waiting worker's request only when the user clicks", async () => {
		const row = { hostId: "local", kind: "worker", group: "you", projectId: "mer", projectName: "Mercury", detail: "", who: "", status: "needs_input", review: "" };
		mocks.stand.auto = [
			{ ...row, key: "asks", sessionId: "asks", title: "Permission fix" },
			{ ...row, key: "tui", sessionId: "tui", title: "Terminal worker" },
		];
		mocks.pending = {
			asks: {
				approval: {
					requestId: "r1",
					summary: "Edit notes.md",
					decisions: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "reject", label: "Reject", kind: "reject_once" }],
				},
			},
		};
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HomeStand showEmpty />
			</QueryClientProvider>,
		);
		expect(screen.getByText("Edit notes.md")).toBeInTheDocument();
		expect(screen.getAllByTestId("crew-approval")).toHaveLength(1);
		expect(mocks.resolve).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Deny" }));
		expect(mocks.resolve).toHaveBeenCalledWith("r1", "reject");
	});

	it("shows the same sections as the Stand beside the chat", async () => {
		mocks.stand.items = [card("Merge it?"), card("Try the export", { category: "test" }), card("Disk is filling up", { category: "info" }), card("CI run", { group: "others", category: undefined })];
		render(<HomeStand showEmpty />);
		expect(screen.getByTestId("stand-now")).toHaveTextContent("Merge it?");
		expect(screen.getByTestId("stand-section-test")).toHaveTextContent("Try the export");
		expect(screen.getByTestId("stand-section-info")).not.toHaveTextContent("Disk is filling up");
		expect(screen.queryByText("CI run")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: /Running elsewhere/ }));
		expect(screen.getByTestId("stand-others-row")).toHaveTextContent("CI run");
	});
});
