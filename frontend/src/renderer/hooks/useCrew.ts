import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clientForSessionHost } from "../lib/host-clients";
import { buildCrew, crewDiffFromManifest, currentPlan, type CrewDiff, type CrewModel } from "../lib/crew";
import {
	pendingApproval,
	pendingUserInput,
	type ConversationActivity,
	type ConversationPlan,
} from "../types/conversation";
import {
	isOrchestratorSession,
	sessionIsActive,
	sessionWorkspaceReady,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { toSnapshot } from "./useConversation";
import { sessionWorkspaceFilesQueryKey, sessionWorkspaceFilesQueryOptions, type WorkspaceFilesResponse } from "./useSessionWorkspaceFiles";
import { useRemoteProjectQuery, workspaceQueryOptions } from "./useWorkspaceQuery";

/** Worktrees change without an event, so the crew reads them on a gentle clock. */
const DIFF_POLL_MS = 20_000;
/**
 * A worker whose agent is not mid-turn leaves its worktree alone, and a turn that
 * just ended gets one last read. Only a person editing by hand can change it, so
 * a slow clock is enough. Measured on a busy PC: 92% of the daemon's manifest
 * reads were for workers with no turn running.
 */
const IDLE_DIFF_POLL_MS = 120_000;

/**
 * How often one worker's worktree is read. An unknown activity (an older daemon,
 * a terminal agent that reports none) keeps the fast clock: slowing down on a
 * guess could show a stale diff.
 */
export function crewDiffPollMs(worker: Pick<WorkspaceSession, "activity">): number {
	const state = worker.activity?.state;
	return state === undefined || state === "active" || state === "unknown" ? DIFF_POLL_MS : IDLE_DIFF_POLL_MS;
}

/** Re-evaluate who has gone quiet. Coarse on purpose: the threshold is minutes. */
const QUIET_TICK_MS = 30_000;
/** A page small enough to poll: the newest rows hold the turn's plan and, nearly always, the pending request. */
const CREW_CONVERSATION_LIMIT = 40;
/** Earlier pages read, at most, to find a waiting worker's request that is not on the newest one. */
const PENDING_SEARCH_PAGES = 10;
const PENDING_SEARCH_LIMIT = 500;
const CREW_CONVERSATION_OUTPUT_LIMIT = 64;
const CONVERSATION_POLL_MS = 15_000;

const EMPTY_SESSIONS: WorkspaceSession[] = [];

/** A worker whose worktree the daemon can read. Cloud workers have none on this machine. */
function hasReadableWorktree(session: WorkspaceSession): boolean {
	return !isOrchestratorSession(session) && sessionIsActive(session) && !session.needsResume && sessionWorkspaceReady(session);
}

/** The current time, refreshed every `intervalMs` while `running`; frozen at mount otherwise. */
function useClock(running: boolean, intervalMs: number): Date {
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		if (!running) return;
		setNow(new Date());
		const id = window.setInterval(() => setNow(new Date()), intervalMs);
		return () => window.clearInterval(id);
	}, [intervalMs, running]);
	return now;
}

/**
 * The diff each worker's worktree carries, in `workers` order. With `poll` this
 * caller keeps them current: a working agent every 20 s, an idle one every two
 * minutes, and one more read the moment a worker stops working, so the diff it
 * left behind shows at once.
 */
export function useCrewDiffs(workers: WorkspaceSession[], hostId: string | undefined, enabled: boolean, poll: boolean): (CrewDiff | undefined)[] {
	const queryClient = useQueryClient();
	const diffs = useQueries({
		queries: workers.map((worker) => ({
			...sessionWorkspaceFilesQueryOptions(worker.id, undefined, hostId),
			enabled,
			refetchInterval: poll ? crewDiffPollMs(worker) : (false as const),
			// Shared with the Files view's cache entry; only this observer reads the reduction.
			select: (data: WorkspaceFilesResponse): CrewDiff => crewDiffFromManifest(data),
		})),
		combine: (results) => results.map((result) => result.data),
	});
	const working = useRef(new Map<string, boolean>());
	useEffect(() => {
		if (!poll || !enabled) return;
		const next = new Map<string, boolean>();
		for (const worker of workers) {
			const now = crewDiffPollMs(worker) === DIFF_POLL_MS;
			next.set(worker.id, now);
			if (working.current.get(worker.id) === true && !now) {
				void queryClient.invalidateQueries({ queryKey: sessionWorkspaceFilesQueryKey(worker.id, hostId), exact: true });
			}
		}
		working.current = next;
	}, [enabled, hostId, poll, queryClient, workers]);
	return diffs;
}

export type UseCrewResult = {
	model: CrewModel;
	/** The project's sessions the model was built from, for callers that need the raw rows. */
	sessions: WorkspaceSession[];
	/** Wall clock the model was evaluated at; relative times render from the same instant. */
	now: Date;
};

/**
 * Every worker of the orchestrator's project, with the diff each worktree carries.
 * `enabled` is false while nothing on screen shows the crew. `poll` makes this
 * caller keep the worktrees fresh: every observer with an interval runs its own
 * timer, so exactly one caller (the control bar, always mounted with the crew)
 * polls and the rail and tabs read what it keeps current.
 */
export function useCrew(orchestrator: WorkspaceSession | undefined, enabled = true, poll = false): UseCrewResult {
	const hostId = orchestrator?.hostId;
	const projectId = orchestrator?.workspaceId;
	const selectProjectSessions = useCallback(
		(workspaces: WorkspaceSummary[]) => workspaces.find((workspace) => workspace.id === projectId)?.sessions ?? EMPTY_SESSIONS,
		[projectId],
	);
	const local = useQuery({ ...workspaceQueryOptions, select: selectProjectSessions, enabled: !hostId && Boolean(projectId) });
	const remote = useRemoteProjectQuery(hostId ?? "", projectId ?? "");
	const sessions = (hostId ? remote.data?.sessions : local.data) ?? EMPTY_SESSIONS;
	// Only a crew that is on screen needs a clock; every other session's inspector calls
	// this hook too and must not re-render every 30 seconds for nothing.
	const now = useClock(Boolean(orchestrator) && enabled, QUIET_TICK_MS);
	const readable = useMemo(() => sessions.filter(hasReadableWorktree), [sessions]);
	const diffs = useCrewDiffs(readable, hostId, enabled && Boolean(orchestrator), poll);
	const model = useMemo(() => {
		const byId = new Map<string, CrewDiff>();
		readable.forEach((worker, index) => {
			const diff = diffs[index];
			if (diff) byId.set(worker.id, diff);
		});
		return buildCrew({ sessions, diffs: byId, now: now.getTime() });
	}, [diffs, now, readable, sessions]);
	return { model, sessions, now };
}

export type CrewConversation = {
	plan?: ConversationPlan;
	approval?: ConversationActivity;
	question?: ConversationActivity;
};

/**
 * What a chat worker is doing right now: the plan of its turn and any request
 * waiting on the person. A small page of the conversation on its own cache entry,
 * so watching ten workers never pulls ten full transcripts into the chat cache.
 * A Terminal worker has no conversation: it answers with nothing, and the row
 * falls back to its derived status.
 */
export function useCrewConversation(session: WorkspaceSession, enabled: boolean): CrewConversation | undefined {
	return usePendingRequest(
		session.id,
		session.hostId,
		enabled && session.mode === "chat" && sessionIsActive(session) && !session.needsResume,
		session.status === "needs_input",
	);
}

/**
 * The same read by session id, for a row that holds no session record. waiting
 * says the worker needs input: parallel tools can push its unanswered request off
 * the newest page, so earlier pages are read until the request turns up.
 */
export function usePendingRequest(sessionId: string, hostId: string | undefined, watch: boolean, waiting: boolean): CrewConversation | undefined {
	const query = useQuery({
		queryKey: crewConversationQueryKey(sessionId, hostId),
		enabled: watch,
		staleTime: 10_000,
		refetchInterval: CONVERSATION_POLL_MS,
		retry: false,
		queryFn: async (): Promise<CrewConversation> => {
			const read = async (limit: number, beforeSequence?: number) => {
				const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
					params: { path: { sessionId }, query: { limit, beforeSequence, outputLimit: CREW_CONVERSATION_OUTPUT_LIMIT } },
				});
				if (error || !data) throw error ?? new Error("conversation unavailable");
				return toSnapshot(data as Parameters<typeof toSnapshot>[0]);
			};
			let snapshot = await read(CREW_CONVERSATION_LIMIT);
			const plan = currentPlan(snapshot);
			// The daemon caps a page's activities and bytes whatever the limit says, so
			// only an earlier page can hold a request that parallel work pushed back.
			for (let page = 0; waiting && page < PENDING_SEARCH_PAGES && snapshot.hasMoreBefore; page += 1) {
				if (pendingApproval(snapshot) || pendingUserInput(snapshot)) break;
				snapshot = await read(PENDING_SEARCH_LIMIT, snapshot.oldestSequence);
			}
			return { plan, approval: pendingApproval(snapshot), question: pendingUserInput(snapshot) };
		},
	});
	return watch ? query.data : undefined;
}

export const crewConversationQueryKey = (sessionId: string, hostId?: string) =>
	hostId ? (["crew-conversation", hostId, sessionId] as const) : (["crew-conversation", sessionId] as const);
