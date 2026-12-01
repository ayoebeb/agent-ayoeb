/**
 * Daemon-owned user preferences.
 *
 * Read from and written to the daemon rather than held in the renderer, because
 * `ao spawn`, mobile, and headless spawns resolve the same value. A preference
 * kept in one client would look correct in Settings and disagree with the others.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import type { SessionMode } from "../types/workspace";

/** `disabledModels` lists the models pickers leave out; empty or unset means every catalog model. */
export type HarnessDefault = Pick<components["schemas"]["HarnessDefault"], "disabledModels">;

export const settingsQueryKey = ["settings"] as const;

export interface Settings {
	harnessDefaults?: Record<string, HarnessDefault>;
	/** Applies to sessions created from now on; never to an existing one. */
	defaultSessionMode: SessionMode;
	/** Agents that can run in chat mode today. Empty means chat is unavailable. */
	chatHarnesses: string[];
	/** Deployment client identity (AO_CLIENT); empty when unset. */
	client: string;
	/** Whether the local offering is available on this daemon. */
	localEnabled: boolean;
	/** Whether the cloud offering is available: on for everyone with a configured control plane. */
	cloudEnabled: boolean;
	/** Cloud control plane base URL; empty when cloud is not configured. */
	cloudControlPlaneUrl: string;
	/** Whether the daemon's AO_TRACKER_INTAKE gate is on. Off hides intake controls. */
	trackerIntakeEnabled: boolean;
	/** Idle open sessions move to a harness release installed while they ran. */
	versionRefresh?: boolean;
	/** New chat sessions get tools to drive desktop apps through Cua Driver. */
	computerUse?: boolean;
	/** Days an archived session with a released worktree is kept before the daemon deletes it; 0 keeps it. */
	sessionRetentionDays?: number;
	/** AO continues sessions stopped on a usage limit once it resets. Absent on a daemon that predates it. */
	usageLimitAutoResume?: boolean;
	/** The most continued turns that run at once. */
	usageLimitMaxResumes?: number;
	/** A project orchestrator waiting for the user raises a distinct, hard-to-miss notification. Absent on a daemon that predates it. */
	orchestratorWaitingEnabled?: boolean;
	/** Minutes a question stays unanswered before it is announced a second time; 0 turns the reminder off. */
	orchestratorWaitingRenotifyMinutes?: number;
	/** Most iterations an Autopilot task run may take before it parks itself. Absent on a daemon that predates Autopilot. */
	autopilotMaxIterations?: number;
	/** The disk limits. Absent on a daemon that predates them. */
	storageLimits?: StorageLimits;
}

export interface StorageLimits {
	/** Size above which the shared Go build cache is due for clearing; 0 is off. */
	goCacheLimitGb: number;
	/** Run `go clean -cache` above the limit; off only logs it. */
	goCacheAutoClean: boolean;
	/** Free space a new worktree needs; 0 is off. */
	minFreeDiskGb: number;
	/** Remove a finished session's temp folder; off only logs what would go. */
	sessionTempAutoClean: boolean;
	/** Rotate daemon.log, dropping old lines; off only notes what it would drop. */
	daemonLogRotation: boolean;
}

const settingsReadTimeoutMs = 10_000;

export function useSettings(hostId?: string, enabled = true) {
	const query = useQuery({
		queryKey: hostId ? ["settings", hostId] : settingsQueryKey,
		enabled,
		// Settings gate the cloud sign-in UI, so this query must recover from a
		// transient startup failure. The daemon can still be booting on first
		// fetch ("AO daemon is starting"); without a refetch the whole cloud
		// offering stays hidden until a manual reload. Poll like the workspace
		// query so it self-heals once the daemon is ready.
		refetchInterval: 15_000,
		retry: 5,
		queryFn: async ({ signal }): Promise<Settings> => {
			// The read is one SQLite row, but the renderer shares six connections
			// to the daemon with its event streams and slow probes, so a read can
			// sit queued behind them. Bound it: a read that never completes would
			// otherwise hold the query in loading, with no retry or refetch, until
			// the app restarts.
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/settings", {
				signal: AbortSignal.any([signal, AbortSignal.timeout(settingsReadTimeoutMs)]),
			});
			if (error) throw error;
			return {
				defaultSessionMode: (data?.defaultSessionMode ?? "tui") as SessionMode,
				harnessDefaults: data?.harnessDefaults ?? {},
				chatHarnesses: data?.chatHarnesses ?? [],
				client: data?.client ?? "",
				// Offering gates fail closed for cloud and open for local, so a daemon
				// that predates them behaves like a plain local install.
				localEnabled: data?.localEnabled ?? true,
				cloudEnabled: data?.cloudEnabled ?? false,
				cloudControlPlaneUrl: data?.cloudControlPlaneUrl ?? "",
				trackerIntakeEnabled: data?.trackerIntakeEnabled ?? false,
				// A daemon that predates the setting never moves sessions.
				versionRefresh: data?.versionRefresh ?? false,
				// A daemon that predates the setting never adds the instruction.
				computerUse: data?.computerUse ?? false,
				// Absent on a daemon that predates retention, which keeps every session.
				sessionRetentionDays: data?.sessionRetentionDays,
				usageLimitAutoResume: data?.usageLimitAutoResume,
				usageLimitMaxResumes: data?.usageLimitMaxResumes,
				// Absent on a daemon that predates the notification, where its controls would do nothing.
				orchestratorWaitingEnabled: data?.orchestratorWaitingEnabled,
				orchestratorWaitingRenotifyMinutes: data?.orchestratorWaitingRenotifyMinutes,
				// Absent on a daemon that predates Autopilot, where its setting would do nothing.
				autopilotMaxIterations: data?.autopilotMaxIterations,
				storageLimits:
					data?.goCacheLimitGb === undefined
						? undefined
						: {
								goCacheLimitGb: data.goCacheLimitGb,
								goCacheAutoClean: data.goCacheAutoClean,
								minFreeDiskGb: data.minFreeDiskGb,
								sessionTempAutoClean: data.sessionTempAutoClean,
								daemonLogRotation: data.daemonLogRotation,
							},
			};
		},
	});

	return {
		settings: query.data,
		isLoading: query.isLoading,
		error: query.error ? apiErrorMessage(query.error) : undefined,
	};
}

export function useUpdateSessionInterface() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (mode: SessionMode) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/session-interface", {
				body: { defaultSessionMode: mode },
			});
			if (error) throw error;
			return data;
		},
		// Refetch rather than writing the value in locally: the daemon is the source
		// of truth, and the control must not claim a change it did not persist.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (mode: SessionMode) => mutation.mutate(mode),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

/** Saves which models one harness offers without replacing other harnesses' entries. */
export function useUpdateHarnessDefault(hostId?: string) {
	const queryClient = useQueryClient();
	const key = hostId ? ["settings", hostId] : settingsQueryKey;
	const mutation = useMutation({
		mutationFn: async ({ agentId, disabledModels }: { agentId: string; disabledModels: string[] }) => {
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).PATCH("/api/v1/settings/harness-defaults/{agent}", {
				params: { path: { agent: agentId } }, body: { disabledModels },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: async (data) => {
			queryClient.setQueryData<Settings>(key, (current) => current ? { ...current, harnessDefaults: data?.harnessDefaults ?? {} } : current);
			await queryClient.invalidateQueries({ queryKey: key, exact: true });
		},
	});
	return { update: mutation.mutateAsync, error: mutation.error ? apiErrorMessage(mutation.error) : undefined };
}

export function useUpdateVersionRefresh() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/version-refresh", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// Refetch rather than writing the value in locally: the daemon is the source
		// of truth, and the control must not claim a change it did not persist.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateStorageLimits() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (limits: StorageLimits) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/storage-limits", {
				body: limits,
			});
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (limits: StorageLimits) => mutation.mutate(limits),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateSessionRetention() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (days: number) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/session-retention", {
				body: { days },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (days: number) => mutation.mutate(days),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateUsageLimitResume() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (input: { enabled: boolean; maxConcurrent: number }) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/usage-limit-resume", { body: input });
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (input: { enabled: boolean; maxConcurrent: number }) => mutation.mutate(input),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

/**
 * Saves the orchestrator-waiting notification preferences. Both values are
 * written together, because the daemon rejects a partial write rather than
 * silently resetting the other one.
 */
export function useUpdateOrchestratorWaiting() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (next: { enabled: boolean; renotifyMinutes: number }) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/orchestrator-waiting", { body: next });
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (next: { enabled: boolean; renotifyMinutes: number }) => mutation.mutate(next),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

/** Saves how many iterations an Autopilot task run may take before it parks itself. */
export function useUpdateAutopilotMaxIterations() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (maxIterations: number) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/autopilot", { body: { maxIterations } });
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (maxIterations: number) => mutation.mutate(maxIterations),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateComputerUse() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/computer-use", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}
