import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { components } from "../../api/schema";
import type { StandData } from "../../renderer/lib/stand-model";
import { ApiError } from "./api";
import { useStand } from "./queries";
import { useAppSession } from "./session-context";

// Autonomous on the phone: the same routes and the same words as the desktop.
// Nothing is derived here. What the daemon reports is what the phone shows.

export type AutopilotRun = components["schemas"]["AutopilotRunResponse"];
export type AutopilotEvent = components["schemas"]["AutopilotEventResponse"];
export type AutopilotView = components["schemas"]["AutopilotViewResponse"];

const OPEN_STATES: ReadonlySet<string> = new Set(["running", "paused_usage_limit", "parked"]);

/** A run that still owns its session: working, paused on the usage limit, or parked for the person. */
export const isOpenRun = (run: Pick<AutopilotRun, "state"> | undefined): boolean => run !== undefined && OPEN_STATES.has(run.state);

/** An older PC has no Autonomous routes; that reads as "no run", never as a failure. */
const routeMissing = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 501);

const EMPTY_VIEW: AutopilotView = { events: [], parked: [], warnings: [] };

const viewKey = (sessionId: string) => ["autopilot", "view", sessionId] as const;
const sessionPath = (sessionId: string) => `/api/v1/sessions/${encodeURIComponent(sessionId)}/autopilot`;

/** Every open run on this PC: for the markers on Stand and in the chat list. */
export function useAutopilotRuns() {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["autopilot", "runs"],
		queryFn: async (): Promise<AutopilotRun[]> => {
			try {
				return (await api.get<{ runs: AutopilotRun[] }>("/api/v1/autopilot")).runs;
			} catch (error) {
				if (routeMissing(error)) return [];
				throw error;
			}
		},
		// Autonomous parks, pauses and finishes by itself, so the markers are asked again.
		refetchInterval: 10_000,
		networkMode: "always",
	});
}

/** One chat's run, log, parked items and return report. A chat that never had a run reads as an empty view. */
export function useAutopilotView(sessionId: string) {
	const { api } = useAppSession();
	return useQuery({
		queryKey: viewKey(sessionId),
		queryFn: async (): Promise<AutopilotView> => {
			try {
				return await api.get<AutopilotView>(sessionPath(sessionId));
			} catch (error) {
				if (routeMissing(error)) return EMPTY_VIEW;
				throw error;
			}
		},
		// A run that is open changes on its own; one that is not is only checked now and then.
		refetchInterval: (query) => (isOpenRun(query.state.data?.run) ? 6_000 : 30_000),
		networkMode: "always",
	});
}

/** Start, stop, continue, and the two things a person does with the report. Each re-reads every Autonomous answer. */
export function useAutopilotActions(sessionId: string) {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const done = () => queryClient.invalidateQueries({ queryKey: ["autopilot"] });
	const post = (path: string, body?: unknown) => api.post<unknown>(path, body);
	const start = useMutation({ mutationFn: (task: string) => post(sessionPath(sessionId), { task }), onSuccess: done });
	const stop = useMutation({ mutationFn: () => post(`${sessionPath(sessionId)}/stop`), onSuccess: done });
	const resume = useMutation({ mutationFn: () => post(`${sessionPath(sessionId)}/resume`), onSuccess: done });
	const resolveItem = useMutation({ mutationFn: (eventId: string) => post(`/api/v1/autopilot/items/${encodeURIComponent(eventId)}/resolve`), onSuccess: done });
	const undoDecision = useMutation({ mutationFn: (eventId: string) => post(`/api/v1/autopilot/items/${encodeURIComponent(eventId)}/undo`), onSuccess: done });
	return { start, stop, resume, resolveItem, undoDecision };
}

/** The open run of one chat, if the list of open runs names one. */
export const runForSession = (runs: readonly AutopilotRun[] | undefined, sessionId: string): AutopilotRun | undefined =>
	runs?.find((run) => run.sessionId === sessionId && isOpenRun(run));

/** What a state says in short, with the desktop's words. */
export function runBadge(run: AutopilotRun): string {
	switch (run.state) {
		case "running":
			return `Autopilot aan · ronde ${run.iteration + 1} van ${run.maxIterations}`;
		case "parked":
			return "Autopilot wacht op jou";
		case "paused_usage_limit":
			return "Autopilot gepauzeerd";
		default:
			return "Autopilot";
	}
}

const REASONS: Record<string, string> = {
	max_iterations: "Alle rondes zijn gebruikt.",
	stuck: "Drie rondes lang veranderde er niets.",
	needs_input: "Een agent wacht op iets wat Autopilot niet kan beantwoorden.",
	emergency_stop: "Je hebt hem gestopt.",
	user: "Je hebt hem beëindigd.",
	session_ended: "De sessie is afgelopen.",
	goal_done: "De taak is als klaar gemeld.",
};

/** One sentence on where the run stands, as the desktop words it. */
export function stateText(run: AutopilotRun): string {
	const reason = run.endReason ? (REASONS[run.endReason] ?? "") : "";
	switch (run.state) {
		case "running":
			return `Bezig: ronde ${run.iteration + 1} van ${run.maxIterations}`;
		case "paused_usage_limit":
			return "Gepauzeerd door de gebruikslimiet. Hij gaat door zodra de limiet weer vol is.";
		case "parked":
			return `Hij wacht op jou. ${reason}`.trim();
		case "done":
			return "Klaar: de taak is af en alle controles zijn gelukt.";
		default:
			return `Gestopt. ${reason}`.trim();
	}
}

/** The log line's kind, in the desktop's words. */
export const EVENT_LABEL: Record<AutopilotEvent["kind"], string> = {
	started: "Gestart",
	iteration: "Ronde",
	decision: "Keuze",
	parked: "Wacht op jou",
	gate_failed: "Controle mislukt",
	done: "Klaar",
	stopped: "Gestopt",
	run_parked: "Wacht op jou",
	paused: "Gepauzeerd",
	resumed: "Hervat",
	permission_denied: "Toestemming geweigerd",
	wait_diverted: "Had gewacht",
};

/**
 * The Stand without the automatic item of kind "autonomous". PC adds one for every open run, and the phone
 * already shows each run as a strip, so the item would show the run twice (and count it). Parked items
 * (kind "autopilot_parked") stay: they are things for the person. If the runs request fails, nothing is left out,
 * so a run never disappears; while it is still loading the items are left out, because the strip is coming.
 */
export function withoutRunItems(stand: StandData, runs: AutopilotRun[] | undefined, runsFailed: boolean): StandData {
	if (runsFailed) return stand;
	const shown = new Set((runs ?? []).filter(isOpenRun).map((run) => run.sessionId));
	const auto = stand.auto.filter((item) => item.kind !== "autonomous" || (runs !== undefined && !shown.has(item.sessionId)));
	return auto.length === stand.auto.length ? stand : { ...stand, auto };
}

/** `useStand`, with each Autonomous run shown once (see `withoutRunItems`). The rows, the Do now card and every count read this. */
export function useStandBoard() {
	const stand = useStand();
	const runs = useAutopilotRuns();
	const data = useMemo(() => (stand.data ? withoutRunItems(stand.data, runs.data, runs.isError) : undefined), [stand.data, runs.data, runs.isError]);
	return { stand, runs, data };
}
