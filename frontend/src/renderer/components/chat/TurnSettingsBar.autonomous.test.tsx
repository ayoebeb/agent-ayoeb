import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { AutonomousMode } from "../../hooks/useAutonomousMode";
import { TurnSettingsBar } from "./TurnSettingsBar";

// The learned screen has its own tests and reads the daemon; here only that it opens matters.
vi.mock("../AutopilotLearnedDialog", () => ({
	AutopilotLearnedDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="Learned screen" /> : null),
}));
vi.mock("./AgentSwitchPicker", async (original) => ({
	...await original<typeof import("./AgentSwitchPicker")>(),
	AgentModelPicker: () => null,
}));

function autonomousMode(overrides: Partial<AutonomousMode> = {}): AutonomousMode {
	return {
		available: true,
		armed: false,
		active: false,
		arm: vi.fn(),
		disarm: vi.fn(),
		start: vi.fn(),
		stop: vi.fn().mockResolvedValue(undefined),
		stopPending: false,
		...overrides,
	};
}

// Both layouts of the permission picker: the plain menu and the one beside the agent switch.
describe.each([
	["plain picker", undefined],
	["unified picker", { projectId: "p", onPendingChange: vi.fn() }],
] as const)("Autonomous in the %s", (_name, agentSwitch) => {
	function setup(autonomous: AutonomousMode | undefined, settings = { approvalMode: "accept-edits" as const }) {
		const onChange = vi.fn();
		const view = render(
			<TurnSettingsBar harness="claude-code" models={[]} settings={settings} onChange={onChange} agentSwitch={agentSwitch} autonomous={autonomous} />,
		);
		const rerender = (next: AutonomousMode | undefined) =>
			view.rerender(<TurnSettingsBar harness="claude-code" models={[]} settings={settings} onChange={onChange} agentSwitch={agentSwitch} autonomous={next} />);
		return { onChange, rerender, user: userEvent.setup() };
	}
	const picker = () => screen.getByRole("button", { name: /Approval policy for the next turn|Autonomous/ });

	it("is offered beside the permission modes with one plain line, and picking it changes nothing else", async () => {
		const autonomous = autonomousMode();
		const { onChange, user } = setup(autonomous);
		await user.click(picker());

		const row = screen.getByRole("menuitemradio", { name: /Autonomous/ });
		expect(row).toHaveTextContent("Send one task. Ayo carries it out without asking you anything, deciding the way you would.");
		expect(row).toHaveAttribute("aria-checked", "false");
		await user.click(row);

		expect(autonomous.arm).toHaveBeenCalledTimes(1);
		expect(onChange).not.toHaveBeenCalled();
		expect(autonomous.start).not.toHaveBeenCalled();
	});

	it("is not offered where there is no Autonomous (a worker chat)", async () => {
		const { user } = setup(undefined);
		await user.click(picker());
		expect(screen.queryByRole("menuitemradio", { name: /Autonomous/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /What Autonomous learned/ })).not.toBeInTheDocument();
	});

	it("shows Autonomous once picked, with the earlier mode no longer ticked", async () => {
		const { user } = setup(autonomousMode({ armed: true }));
		expect(picker()).toHaveTextContent("Autonomous");
		expect(picker()).toHaveAccessibleName("Autonomous: your next message starts a run");
		await user.click(picker());

		expect(screen.getByRole("menuitemradio", { name: /Autonomous/ })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("menuitemradio", { name: /Accept edits/ })).toHaveAttribute("aria-checked", "false");
	});

	it("goes back to the earlier mode when the run ends", () => {
		const { rerender } = setup(autonomousMode({ active: true }));
		expect(picker()).toHaveTextContent("Autonomous");
		expect(picker()).toHaveAccessibleName("Autonomous run in progress");

		rerender(autonomousMode({ active: false }));
		expect(picker()).toHaveTextContent("Accept edits");
	});

	it("leaves a picked-but-not-started Autonomous at once, with nothing to stop", async () => {
		const autonomous = autonomousMode({ armed: true });
		const { onChange, user } = setup(autonomous);
		await user.click(picker());
		await user.click(screen.getByRole("menuitemradio", { name: /Auto-approve/ }));

		expect(autonomous.disarm).toHaveBeenCalledTimes(1);
		expect(autonomous.stop).not.toHaveBeenCalled();
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange.mock.calls[0][0]).toMatchObject({ approvalMode: "auto" });
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("asks once before another mode ends a run, and a cancel keeps the run and the mode", async () => {
		const autonomous = autonomousMode({ active: true });
		const { onChange, user } = setup(autonomous);
		await user.click(picker());
		await user.click(screen.getByRole("menuitemradio", { name: /Auto-approve/ }));

		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveTextContent("Stop the Autonomous run?");
		expect(autonomous.stop).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Keep running" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(autonomous.stop).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("stops the run through the stop call, then applies the mode that was picked", async () => {
		const autonomous = autonomousMode({ active: true });
		const { onChange, user } = setup(autonomous);
		await user.click(picker());
		await user.click(screen.getByRole("menuitemradio", { name: /Auto-approve/ }));
		await user.click(await screen.findByRole("button", { name: "Stop run and switch" }));

		await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
		expect(onChange.mock.calls[0][0]).toMatchObject({ approvalMode: "auto" });
		expect(autonomous.stop).toHaveBeenCalledTimes(1);
		expect(vi.mocked(autonomous.stop).mock.invocationCallOrder[0]).toBeLessThan(onChange.mock.invocationCallOrder[0]);
	});

	it("keeps the run, the mode and the dialog when the stop fails, and says why", async () => {
		const autonomous = autonomousMode({ active: true, stop: vi.fn().mockRejectedValue(new Error("daemon unreachable")) });
		const { onChange, user } = setup(autonomous);
		await user.click(picker());
		await user.click(screen.getByRole("menuitemradio", { name: /Auto-approve/ }));
		await user.click(await screen.findByRole("button", { name: "Stop run and switch" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Could not stop the run: daemon unreachable");
		expect(onChange).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("opens the What Autonomous learned screen from the same menu", async () => {
		const { user } = setup(autonomousMode());
		await user.click(picker());
		await user.click(screen.getByRole("menuitem", { name: /What Autonomous learned/ }));

		expect(await screen.findByRole("dialog", { name: "Learned screen" })).toBeInTheDocument();
	});
});
