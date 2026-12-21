import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HomeStand } from "./HomeStand";

const mocks = vi.hoisted(() => ({
	stand: { items: [] as unknown[], auto: [] as unknown[], isPending: false, isError: false },
	scopes: [] as unknown[],
	waiting: [] as unknown[],
	navigate: vi.fn(),
}));

vi.mock("../../hooks/useStand", () => ({
	useStand: (scope: unknown) => {
		mocks.scopes.push(scope);
		return mocks.stand;
	},
}));
vi.mock("../../hooks/useOrchestratorWaiting", () => ({ useOrchestratorWaiting: () => ({ waiting: mocks.waiting }) }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => mocks.navigate,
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
		mocks.navigate.mockReset();
	});

	it("reads every project and computer and says when nothing waits", () => {
		render(<HomeStand showEmpty />);
		expect(mocks.scopes.at(-1)).toEqual({ kind: "all" });
		expect(screen.getByRole("heading")).toHaveTextContent("Waiting on you");
		expect(screen.getByTestId("home-stand-empty")).toHaveTextContent("Nothing right now.");
		expect(screen.queryByTestId("home-stand-open")).toBeNull();
	});

	it("stays out of the way on a first run with nothing waiting", () => {
		const { container } = render(<HomeStand showEmpty={false} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("is a short summary, not a second list of the Stand", () => {
		mocks.stand.items = [card("Merge it?"), card("Try the export", { category: "test" }), card("Run the script", { category: "do" }), card("CI run", { group: "others" })];
		render(<HomeStand showEmpty />);
		expect(screen.getByRole("heading")).toHaveTextContent("Waiting on you1");
		expect(screen.getByTestId("home-stand-more")).toHaveTextContent("2 more to test, do or read");
		expect(screen.queryByText("Merge it?")).toBeNull();
		expect(screen.queryByText("Try the export")).toBeNull();
		expect(screen.queryByTestId("stand-item")).toBeNull();
	});

	it("opens the Stand on the Board, of the project that waits first", async () => {
		mocks.stand.items = [card("Merge it?", { projectId: "venus", hostId: "box" })];
		render(<HomeStand showEmpty />);
		await userEvent.click(screen.getByRole("button", { name: "Open the Stand" }));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/host/$hostId/project/$projectId", params: { hostId: "box", projectId: "venus" } });
		// The board of that project opens on its Stand, whatever it showed before.
		expect(window.localStorage.getItem("ao.board-view:box:venus")).toBeNull();
	});

	it("switches a board that was left on the agents back to the Stand", async () => {
		window.localStorage.setItem("ao.board-view:local:mer", "agents");
		mocks.stand.items = [card("Merge it?")];
		render(<HomeStand showEmpty />);
		await userEvent.click(screen.getByRole("button", { name: "Open the Stand" }));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "mer" } });
		expect(window.localStorage.getItem("ao.board-view:local:mer")).toBeNull();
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
		expect(screen.getByTestId("home-waiting-line")).toHaveTextContent("venus: orchestrator is waiting for you");
		expect(screen.getByTestId("home-waiting-line")).not.toHaveTextContent("2 orchestrators");
	});
});
