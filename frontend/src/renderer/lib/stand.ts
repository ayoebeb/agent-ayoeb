import type { QueryClient } from "@tanstack/react-query";
import { apiErrorException } from "./api-error-exception";
import { apiClient } from "./api-client";
import { userClientHeaders } from "./command-runs";
import { clientForHost } from "./host-clients";
import { LOCAL_HOST, type HostId } from "./hosts";
import { standItemKey, type StandAnswer, type StandData, type StandItem } from "./stand-model";

// The pure model lives in stand-model.ts; it is re-exported so existing imports keep working.
export * from "./stand-model";

export const allStandQueryKey = ["stand"] as const;
export const standQueryKey = (hostId: HostId, projectId?: string) => ["stand", hostId, projectId ?? ""] as const;

const clientFor = (hostId: HostId): typeof apiClient => (hostId === LOCAL_HOST ? apiClient : clientForHost(hostId));

/**
 * One computer's Stand, of one project or all. A computer running a build from
 * before the Stand existed has no such route: that reads as nothing there.
 */
export async function fetchStand(hostId: HostId, projectId?: string): Promise<StandData> {
	const { data, error, response } = await clientFor(hostId).GET("/api/v1/stand", {
		params: { query: projectId ? { projectId } : {} },
	});
	if (response?.status === 404 || response?.status === 501) return { items: [], auto: [] };
	if (error || !data) throw apiErrorException(error, "Could not load the Stand");
	const keeps = readLocalKeeps();
	return {
		items: data.items.map((item) => withLocalKeep({ ...item, hostId }, keeps)),
		auto: data.auto.map((item) => ({ ...item, hostId })),
	};
}

/**
 * Sends the user's answer to the orchestrator that owns the item. It names the
 * version the user saw, so an item that changed meanwhile is refused instead of
 * answered blind. Nothing the item describes is performed here.
 *
 * The daemon takes an answer only from the app window, which proves itself with
 * its key, or from a paired device; anything else it refuses in its own words.
 */
export async function answerStandItem(item: StandItem, answer: StandAnswer): Promise<void> {
	const userHeaders = await userClientHeaders(item.hostId).catch(() => ({}));
	// Files make a slow upload: the daemon gives such a request its longer time limit.
	const headers = answer.kind === "text" && answer.attachments?.length ? { ...userHeaders, "X-AO-Attachment-Upload": "1" } : userHeaders;
	const { error } = await clientFor(item.hostId).POST("/api/v1/stand/projects/{projectId}/items/{itemId}/answer", {
		params: { path: { projectId: item.projectId, itemId: item.id } },
		headers,
		body: { ...answer, revision: item.revision },
	});
	if (error) throw apiErrorException(error);
}

/**
 * Removes the version of an item the user saw. Nothing is sent to the
 * orchestrator.
 */
export async function dismissStandItem(item: StandItem): Promise<void> {
	const headers = await userClientHeaders(item.hostId).catch(() => ({}));
	const { error } = await clientFor(item.hostId).POST("/api/v1/stand/projects/{projectId}/items/{itemId}/dismiss", {
		params: { path: { projectId: item.projectId, itemId: item.id } },
		headers,
		body: { revision: item.revision },
	});
	if (error) throw apiErrorException(error);
}

/**
 * Tells the daemon the version of an item the user saw is still needed, so it
 * counts as fresh again. A linked computer on a build from before that route
 * existed cannot take it: the keep is then remembered in this app.
 */
export async function keepStandItem(item: StandItem): Promise<void> {
	const headers = await userClientHeaders(item.hostId).catch(() => ({}));
	const { error, response } = await clientFor(item.hostId).POST("/api/v1/stand/projects/{projectId}/items/{itemId}/keep", {
		params: { path: { projectId: item.projectId, itemId: item.id } },
		headers,
		body: { revision: item.revision },
	});
	if (!error) return;
	// A missing item is a 404 too, but with a code of its own.
	const code = (error as { code?: string }).code;
	if (code === "ROUTE_NOT_FOUND" || (response?.status === 404 && !code)) return rememberLocalKeep(item);
	throw apiErrorException(error);
}

const LOCAL_KEEPS_KEY = "ao.stand.keptLocally";
const LOCAL_KEEPS_MAX_AGE_MS = 30 * 86_400_000;

/** When this app kept an item its computer could not, per version of the item. */
type LocalKeeps = Record<string, string>;

const localKeepKey = (item: StandItem) => `${standItemKey(item)}:${item.revision}`;

function readLocalKeeps(): LocalKeeps {
	try {
		const stored: unknown = JSON.parse(window.localStorage.getItem(LOCAL_KEEPS_KEY) ?? "{}");
		return stored && typeof stored === "object" ? (stored as LocalKeeps) : {};
	} catch {
		return {};
	}
}

function rememberLocalKeep(item: StandItem): void {
	const now = Date.now();
	const keeps = Object.fromEntries(Object.entries(readLocalKeeps()).filter(([, at]) => now - Date.parse(at) < LOCAL_KEEPS_MAX_AGE_MS));
	keeps[localKeepKey(item)] = new Date(now).toISOString();
	try {
		window.localStorage.setItem(LOCAL_KEEPS_KEY, JSON.stringify(keeps));
	} catch {
		// Without storage the line comes back; nothing else is lost.
	}
}

function withLocalKeep(item: StandItem, keeps: LocalKeeps): StandItem {
	const at = keeps[localKeepKey(item)];
	if (!at || (item.keptAt && Date.parse(item.keptAt) >= Date.parse(at))) return item;
	return { ...item, keptAt: at };
}

export function refreshStand(queryClient: QueryClient): Promise<void> {
	return queryClient.invalidateQueries({ queryKey: allStandQueryKey });
}
