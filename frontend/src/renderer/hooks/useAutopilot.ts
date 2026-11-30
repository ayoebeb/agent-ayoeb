import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForHost } from "../lib/host-clients";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { LOCAL_HOST, type HostId } from "../lib/hosts";
import {
	autopilotRunsQueryKey,
	autopilotViewQueryKey,
	fetchAutopilotRuns,
	fetchAutopilotView,
	isOpenAutopilotRun,
	refreshAutopilot,
	runForProject,
	runForSession,
	type AutopilotRunOnHost,
	type AutopilotView,
} from "../lib/autopilot";
import { useConnectedHosts } from "./useHostConnection";

/**
 * Every open Autopilot run on this computer and each connected host, for the
 * sidebar markers. The daemon is the source of truth and Autopilot changes state
 * on its own (it parks, finishes, pauses), so the markers poll; a mutation made
 * here refreshes them at once.
 */
export function useAutopilotRuns(): { runs: AutopilotRunOnHost[] } {
	const connected = useConnectedHosts();
	const hosts = useMemo(() => [LOCAL_HOST, ...connected], [connected]);
	const queries = useQueries({
		queries: hosts.map((hostId) => ({
			queryKey: autopilotRunsQueryKey(hostId),
			queryFn: () => fetchAutopilotRuns(hostId),
			// The browser preview has no daemon behind it: a read would hang on the
			// dev proxy and hold one of the page's few connections until it is full.
			enabled: !usesPreviewWorkspaceData,
			retry: 1,
			refetchInterval: 10_000,
		})),
	});
	// A failed read keeps the last answer rather than dropping a marker the user may still need.
	return { runs: queries.flatMap((query) => query.data ?? []) };
}

/** The open run in one project, for the sidebar row. */
export function useProjectAutopilot(hostId: HostId, projectId: string): AutopilotRunOnHost | undefined {
	const { runs } = useAutopilotRuns();
	return runForProject(runs, hostId, projectId);
}

/**
 * One session's run, log and return report.
 *
 * Every session switch mounts a fresh read, so it is cheap by construction: a view
 * is kept for 30 seconds, and a session with no open run is only re-read when the
 * window regains focus, when the shared list of open runs (which the sidebar
 * already polls) names a run this view does not know yet, and on a slow 60 second
 * poll while the page is visible. That is how a run started somewhere else (the
 * CLI, the phone, another computer) shows up without the heavy polling that slowed
 * session switches. A session with an open run parks, pauses and finishes by
 * itself, so it is polled every 8 seconds.
 */
export function useAutopilotView(hostId: HostId, sessionId: string | undefined, enabled = true) {
	const queryClient = useQueryClient();
	const active = enabled && Boolean(sessionId) && !usesPreviewWorkspaceData;
	const viewKey = autopilotViewQueryKey(hostId, sessionId ?? "");
	const query = useQuery({
		queryKey: viewKey,
		queryFn: () => fetchAutopilotView(hostId, sessionId as string),
		enabled: active,
		retry: 1,
		staleTime: 30_000,
		refetchOnWindowFocus: true,
		refetchInterval: (q: { state: { data?: AutopilotView } }) =>
			isOpenAutopilotRun(q.state.data?.run) ? VIEW_POLL_OPEN_MS : VIEW_POLL_IDLE_MS,
	});
	// The shared list of open runs is read from the cache, with no observer of its
	// own: a subscription that re-rendered the top bar on every poll made session
	// switches slower. The check runs in a cache listener instead, and only when
	// that list changes.
	// The run the list named when the view was last forced to re-read: a list that
	// says "open" while the daemon's own view says otherwise is read once, not forever.
	const forcedFor = useRef("");
	const viewUpdatedAt = query.dataUpdatedAt;
	useEffect(() => {
		if (!active || !sessionId) return undefined;
		const check = () => {
			const runs = queryClient.getQueryData<AutopilotRunOnHost[]>(autopilotRunsQueryKey(hostId)) ?? [];
			const listed = runForSession(runs, hostId, sessionId);
			if (!listed || !isOpenAutopilotRun(listed)) {
				forcedFor.current = "";
				return;
			}
			const state = queryClient.getQueryState<AutopilotView>(viewKey);
			// A view that is being read, or has never been read, will see the run itself.
			if (!state || state.data === undefined || state.fetchStatus === "fetching") return;
			if (isOpenAutopilotRun(state.data.run)) return;
			const token = `${listed.id}:${listed.state}`;
			if (forcedFor.current === token) return;
			forcedFor.current = token;
			void queryClient.invalidateQueries({ queryKey: viewKey, exact: true });
		};
		check();
		return queryClient.getQueryCache().subscribe((event) => {
			const key = event.query.queryKey;
			if (event.type === "updated" && key[0] === "autopilot" && key[1] === "runs") check();
		});
		// viewKey is rebuilt on every render from hostId and sessionId; the view
		// finishing a read (viewUpdatedAt) is a moment to compare it with the list.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active, hostId, sessionId, queryClient, viewUpdatedAt]);
	return query;
}

/** How often a session's view is re-read while it has an open run, and while it has none. */
export const VIEW_POLL_OPEN_MS = 8_000;
export const VIEW_POLL_IDLE_MS = 60_000;

function clientFor(hostId: HostId) {
	return hostId === LOCAL_HOST ? apiClient : clientForHost(hostId);
}

/**
 * The user's three Autopilot actions on one session, plus marking a parked item
 * handled. Each refreshes every Autopilot read on success, so the badge and the
 * log never claim a change the daemon did not make.
 */
export function useAutopilotActions(hostId: HostId, sessionId: string) {
	const queryClient = useQueryClient();
	const sessionPath = { params: { path: { sessionId } } };
	const done = async () => {
		await refreshAutopilot(queryClient);
	};

	const start = useMutation({
		mutationFn: async (input: { task: string; maxIterations?: number }): Promise<AutopilotView> => {
			const { data, error } = await clientFor(hostId).POST("/api/v1/sessions/{sessionId}/autopilot", {
				...sessionPath,
				body: { task: input.task, ...(input.maxIterations ? { maxIterations: input.maxIterations } : {}) },
			});
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: done,
	});
	const stop = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientFor(hostId).POST("/api/v1/sessions/{sessionId}/autopilot/stop", sessionPath);
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: done,
	});
	const resume = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientFor(hostId).POST("/api/v1/sessions/{sessionId}/autopilot/resume", sessionPath);
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: done,
	});
	const resolveItem = useMutation({
		mutationFn: async (eventId: string) => {
			const { data, error } = await clientFor(hostId).POST("/api/v1/autopilot/items/{eventId}/resolve", {
				params: { path: { eventId } },
			});
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: done,
	});
	const undoDecision = useMutation({
		mutationFn: async (eventId: string) => {
			const { data, error } = await clientFor(hostId).POST("/api/v1/autopilot/items/{eventId}/undo", {
				params: { path: { eventId } },
			});
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: done,
	});

	return {
		start,
		stop,
		resume,
		resolveItem,
		undoDecision,
		error: [start, stop, resume, resolveItem, undoDecision].map((m) => m.error).find(Boolean)?.message,
	};
}
