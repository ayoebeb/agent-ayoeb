import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutopilotEvent, AutopilotRun, AutopilotView } from "../../lib/autopilot";

const { viewMock, stopMock, resolveMock } = vi.hoisted(() => ({ viewMock: vi.fn(), stopMock: vi.fn(), resolveMock: vi.fn() }));
const idle = (mutate: ReturnType<typeof vi.fn>) => ({ mutate, isPending: false, error: null });
vi.mock("../../hooks/useAutopilot", () => ({
	useAutopilotView: () => ({ data: viewMock() }),
	useAutopilotActions: () => ({
		start: idle(vi.fn()),
		stop: idle(stopMock),
		resume: idle(vi.fn()),
		resolveItem: idle(resolveMock),
		undoDecision: idle(vi.fn()),
		error: undefined,
	}),
}));
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { autopilotMaxIterations: 30 }, isLoading: false, error: undefined }),
}));

import { AutonomousRunStrip } from "./AutonomousRunStrip";

const run = (overrides: Partial<AutopilotRun> = {}): AutopilotRun => ({
	id: "ap_1",
	sessionId: "mer-orchestrator-1",
	projectId: "mer",
	task: "Make the importer twice as fast",
	criteria: "",
	state: "running",
	iteration: 2,
	maxIterations: 30,
	stagnantIterations: 0,
	lastGap: "",
	evidence: "",
	ciGap: "",
	permissionsAllowed: 0,
	permissionsDenied: 0,
	startedAt: "2026-11-17T09:00:00Z",
	updatedAt: "2026-11-17T09:00:00Z",
	openParkedItemCount: 0,
	...overrides,
});

const event = (overrides: Partial<AutopilotEvent> = {}): AutopilotEvent => ({
	id: "ape_1",
	runId: "ap_1",
	sessionId: "mer-orchestrator-1",
	kind: "iteration",
	iteration: 2,
	summary: "Tests still failing in importer_test",
	detail: "",
	basedOn: [],
	createdAt: "2026-11-17T09:10:00Z",
	...overrides,
});

const view = (overrides: Partial<AutopilotView> = {}): AutopilotView => ({ events: [], parked: [], warnings: [], ...overrides });

beforeEach(() => {
	for (const mock of [viewMock, stopMock, resolveMock]) mock.mockReset();
	viewMock.mockReturnValue(view());
	window.localStorage.clear();
});

describe("AutonomousRunStrip", () => {
	it("renders nothing without an open run", () => {
		const { container } = render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);
		expect(container).toBeEmptyDOMElement();

		viewMock.mockReturnValue(view({ run: run({ state: "done" }) }));
		const second = render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);
		expect(second.container).toBeEmptyDOMElement();
	});

	it("shows the round, the task and the newest log event while it runs", () => {
		viewMock.mockReturnValue(view({ run: run(), events: [event()] }));
		render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);

		expect(screen.getByTestId("autonomous-strip-state")).toHaveTextContent("Autonomous on · 3 of 30");
		expect(screen.getByTestId("autonomous-strip-task")).toHaveTextContent("Make the importer twice as fast");
		expect(screen.getByTestId("autonomous-strip-now")).toHaveTextContent("Tests still failing in importer_test");
	});

	it("shows what the last round left open, but only when something is", () => {
		viewMock.mockReturnValue(view({ run: run() }));
		const { rerender } = render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);
		expect(screen.queryByTestId("autonomous-strip-gap")).not.toBeInTheDocument();

		viewMock.mockReturnValue(view({ run: run({ lastGap: "CI is red" }) }));
		rerender(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);
		expect(screen.getByTestId("autonomous-strip-gap")).toHaveTextContent("CI is red");
	});

	it("stops the run with one click and no confirmation", async () => {
		viewMock.mockReturnValue(view({ run: run() }));
		render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);

		await userEvent.click(screen.getByRole("button", { name: "Stop Autonomous" }));
		expect(stopMock).toHaveBeenCalledTimes(1);
	});

	it("lists a parked item with Mark handled, and marks the strip as needing the owner", async () => {
		const parked = event({ id: "ape_9", kind: "parked", summary: "Buy more CI minutes", detail: "money: the free minutes ran out" });
		viewMock.mockReturnValue(view({ run: run({ state: "parked", openParkedItemCount: 1 }), parked: [parked] }));
		render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);

		expect(screen.getByTestId("autonomous-strip")).toHaveAttribute("data-autopilot-state", "parked");
		expect(screen.getByTestId("autonomous-strip-state")).toHaveTextContent("Autonomous parked · needs you");
		const item = screen.getByTestId("autonomous-strip-parked");
		expect(item).toHaveTextContent("Buy more CI minutes");
		await userEvent.click(within(item).getByRole("button", { name: "Mark handled" }));
		expect(resolveMock).toHaveBeenCalledWith("ape_9");
	});

	it("opens the log without a start form", async () => {
		viewMock.mockReturnValue(view({ run: run(), events: [event()] }));
		render(<AutonomousRunStrip sessionId="mer-orchestrator-1" />);

		await userEvent.click(screen.getByRole("button", { name: "Log" }));
		expect(await screen.findByTestId("autopilot-log")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start Autonomous" })).not.toBeInTheDocument();
	});
});
