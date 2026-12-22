import { useCallback, useEffect, useState } from "react";
import type { HostId } from "../lib/hosts";
import { isOpenAutopilotRun, type AutopilotRun } from "../lib/autopilot";
import { useAutopilotActions, useAutopilotView } from "./useAutopilot";

/**
 * What the chat composer's mode picker needs for "Autonomous".
 *
 * Autonomous is Autopilot reached from the picker. Picking it only arms it: the
 * next message the owner sends becomes the task of a run, started through the
 * same call the Autopilot dialog uses. While a run is open (working, paused or
 * parked) the picker shows Autonomous; choosing another mode stops the run first.
 * The permission mode underneath is never changed, so when the run ends the picker
 * simply shows the earlier mode again.
 */
export interface AutonomousMode {
	/** This chat can run Autonomous: an orchestrator chat on this computer. */
	available: boolean;
	/** Picked, and the next message starts a run. */
	armed: boolean;
	/** A run is open on this session. */
	active: boolean;
	run?: AutopilotRun;
	/** Arm it: the next message starts a run. */
	arm: () => void;
	/** Leave it without a run to stop. */
	disarm: () => void;
	/** Start a run with this task. Rejects with the daemon's message when it cannot start. */
	start: (task: string) => Promise<void>;
	/** Stop the open run. Rejects with the daemon's message when it cannot stop. */
	stop: () => Promise<void>;
	stopPending: boolean;
}

/** The longest task the daemon keeps (AutopilotMaxTaskRunes); a longer message is refused, not cut. */
export const AUTONOMOUS_TASK_MAX_CHARS = 8000;

/**
 * Sends the owner's next message as the task of a run. Nothing is cleared when it
 * throws, so the composer keeps the text and files and the owner can retry: a refused
 * message, a daemon that cannot start the run, or files that could not follow it.
 *
 * The task is the typed text only. Files, captures and annotations do not go through the
 * start call, so with any of them the same message is sent to the session right after the
 * run starts. If that second send fails the run is already open, which makes a retry an
 * ordinary message to the same session.
 */
export async function sendAsAutonomousTask(
	autonomous: Pick<AutonomousMode, "start">,
	input: {
		text: string;
		hasExtras: boolean;
		sendMessage: () => Promise<unknown>;
		refused: { needsText: string; tooLong: string };
	},
): Promise<unknown> {
	const task = input.text.trim();
	if (!task) throw new Error(input.refused.needsText);
	if ([...task].length > AUTONOMOUS_TASK_MAX_CHARS) throw new Error(input.refused.tooLong);
	await autonomous.start(task);
	return input.hasExtras ? input.sendMessage() : undefined;
}

export function useAutonomousMode(hostId: HostId, sessionId: string | undefined, enabled: boolean): AutonomousMode {
	const { data: view } = useAutopilotView(hostId, sessionId, enabled);
	const actions = useAutopilotActions(hostId, sessionId ?? "");
	const [armed, setArmed] = useState(false);
	const run = view?.run;
	const active = enabled && isOpenAutopilotRun(run);

	// Another session, or a session that can no longer take a run, carries no armed pick over.
	useEffect(() => {
		setArmed(false);
	}, [hostId, sessionId, enabled]);

	const start = useCallback(
		async (task: string) => {
			await actions.start.mutateAsync({ task });
			setArmed(false);
		},
		// mutateAsync is stable; the mutation object is not.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[actions.start.mutateAsync],
	);
	const stop = useCallback(
		async () => {
			await actions.stop.mutateAsync();
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[actions.stop.mutateAsync],
	);

	return {
		available: enabled,
		armed: enabled && armed && !active,
		active,
		run: active ? run : undefined,
		arm: useCallback(() => setArmed(true), []),
		disarm: useCallback(() => setArmed(false), []),
		start,
		stop,
		stopPending: actions.stop.isPending,
	};
}
