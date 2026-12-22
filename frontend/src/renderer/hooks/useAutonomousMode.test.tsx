import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutopilotRun } from "../lib/autopilot";

const { viewMock, startMock, stopMock } = vi.hoisted(() => ({
	viewMock: vi.fn(),
	startMock: vi.fn(),
	stopMock: vi.fn(),
}));
vi.mock("./useAutopilot", () => ({
	useAutopilotView: () => ({ data: viewMock() }),
	useAutopilotActions: () => ({
		start: { mutateAsync: startMock, isPending: false },
		stop: { mutateAsync: stopMock, isPending: false },
	}),
}));

import { AUTONOMOUS_TASK_MAX_CHARS, sendAsAutonomousTask, useAutonomousMode } from "./useAutonomousMode";

const run = (state: AutopilotRun["state"]) => ({ id: "ap_1", sessionId: "orch", state }) as AutopilotRun;

beforeEach(() => {
	for (const mock of [viewMock, startMock, stopMock]) mock.mockReset();
	viewMock.mockReturnValue({ events: [], parked: [], warnings: [] });
	startMock.mockResolvedValue({});
	stopMock.mockResolvedValue({});
});

describe("useAutonomousMode", () => {
	it("is armed by a pick and does nothing until a message is sent", () => {
		const { result } = renderHook(() => useAutonomousMode("local", "orch", true));
		expect(result.current).toMatchObject({ available: true, armed: false, active: false });

		act(() => result.current.arm());
		expect(result.current).toMatchObject({ armed: true, active: false });
		expect(startMock).not.toHaveBeenCalled();

		act(() => result.current.disarm());
		expect(result.current.armed).toBe(false);
	});

	it.each(["running", "parked", "paused_usage_limit"] as const)("is active while a run is %s, and then is no longer armed", (state) => {
		viewMock.mockReturnValue({ run: run(state), events: [], parked: [], warnings: [] });
		const { result } = renderHook(() => useAutonomousMode("local", "orch", true));
		act(() => result.current.arm());

		expect(result.current).toMatchObject({ active: true, armed: false });
		expect(result.current.run?.state).toBe(state);
	});

	it("is not active once the run ended, which hands the picker back to the earlier mode", () => {
		viewMock.mockReturnValue({ run: run("done"), events: [], parked: [], warnings: [] });
		const { result } = renderHook(() => useAutonomousMode("local", "orch", true));
		expect(result.current).toMatchObject({ active: false, armed: false, run: undefined });
	});

	it("starts the run through the start call and disarms once it is running", async () => {
		const { result } = renderHook(() => useAutonomousMode("local", "orch", true));
		act(() => result.current.arm());
		await act(() => result.current.start("Ship the importer"));

		expect(startMock).toHaveBeenCalledWith({ task: "Ship the importer" });
		expect(result.current.armed).toBe(false);
	});

	it("stays armed when the start fails, so the message can be sent again", async () => {
		startMock.mockRejectedValue(new Error("The session could not be reached"));
		const { result } = renderHook(() => useAutonomousMode("local", "orch", true));
		act(() => result.current.arm());
		await expect(act(() => result.current.start("Ship it"))).rejects.toThrow("could not be reached");

		expect(result.current.armed).toBe(true);
	});

	it("stops through the stop call", async () => {
		viewMock.mockReturnValue({ run: run("running"), events: [], parked: [], warnings: [] });
		const { result } = renderHook(() => useAutonomousMode("local", "orch", true));
		await act(() => result.current.stop());
		expect(stopMock).toHaveBeenCalledTimes(1);
	});

	it("carries no pick over to another session, and is unavailable where it is not enabled", () => {
		const { result, rerender } = renderHook(({ id, enabled }) => useAutonomousMode("local", id, enabled), {
			initialProps: { id: "orch", enabled: true },
		});
		act(() => result.current.arm());
		expect(result.current.armed).toBe(true);

		rerender({ id: "other", enabled: true });
		expect(result.current.armed).toBe(false);

		rerender({ id: "other", enabled: false });
		expect(result.current).toMatchObject({ available: false, armed: false, active: false });
	});
});

describe("sendAsAutonomousTask", () => {
	const refused = { needsText: "Type the task first", tooLong: "Too long" };
	const input = (overrides: Partial<Parameters<typeof sendAsAutonomousTask>[1]> = {}) => ({
		text: "  Make the importer twice as fast  ",
		hasExtras: false,
		sendMessage: vi.fn().mockResolvedValue("sent"),
		refused,
		...overrides,
	});

	it("starts a run with the message as the task and sends nothing else", async () => {
		const start = vi.fn().mockResolvedValue(undefined);
		const args = input();
		await expect(sendAsAutonomousTask({ start }, args)).resolves.toBeUndefined();

		expect(start).toHaveBeenCalledWith("Make the importer twice as fast");
		expect(args.sendMessage).not.toHaveBeenCalled();
	});

	it("rejects when the run cannot start, so the composer keeps the text and the files", async () => {
		const start = vi.fn().mockRejectedValue(new Error("Autonomous is already on for this session"));
		const args = input({ hasExtras: true });
		await expect(sendAsAutonomousTask({ start }, args)).rejects.toThrow("already on");

		expect(args.sendMessage).not.toHaveBeenCalled();
	});

	it("sends the same message with its files right after the run starts", async () => {
		const order: string[] = [];
		const start = vi.fn(async () => { order.push("start"); });
		const args = input({ hasExtras: true, sendMessage: vi.fn(async () => { order.push("send"); return "sent"; }) });

		await expect(sendAsAutonomousTask({ start }, args)).resolves.toBe("sent");
		expect(order).toEqual(["start", "send"]);
	});

	it("rejects when the files cannot follow, leaving the run open so a retry is an ordinary message", async () => {
		const start = vi.fn().mockResolvedValue(undefined);
		const args = input({ hasExtras: true, sendMessage: vi.fn().mockRejectedValue(new Error("upload failed")) });
		await expect(sendAsAutonomousTask({ start }, args)).rejects.toThrow("upload failed");
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("refuses an empty message, and one the daemon would cut short, without starting anything", async () => {
		const start = vi.fn();
		await expect(sendAsAutonomousTask({ start }, input({ text: "   ", hasExtras: true }))).rejects.toThrow("Type the task first");
		await expect(sendAsAutonomousTask({ start }, input({ text: "x".repeat(AUTONOMOUS_TASK_MAX_CHARS + 1) }))).rejects.toThrow("Too long");
		expect(start).not.toHaveBeenCalled();

		await sendAsAutonomousTask({ start: start.mockResolvedValue(undefined) }, input({ text: "x".repeat(AUTONOMOUS_TASK_MAX_CHARS) }));
		expect(start).toHaveBeenCalledTimes(1);
	});
});
