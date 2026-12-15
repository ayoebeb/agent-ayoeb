import type { QueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorException } from "./api-error-exception";
import { apiClient } from "./api-client";
import { userClientHeaders } from "./command-runs";
import { clientForHost } from "./host-clients";
import { LOCAL_HOST, type HostId } from "./hosts";
import type { FileAttachmentPayload } from "../hooks/useFileAttachments";

/**
 * The Stand: what waits on the user and what runs or waits on someone else.
 * Every item is read from the daemon of the computer it belongs to, and an
 * answer goes back to that computer.
 */
export type StandItem = components["schemas"]["StandItemResponse"] & { hostId: HostId };
export type StandAutoItem = components["schemas"]["StandAutoItemResponse"] & { hostId: HostId };
export type StandData = { items: StandItem[]; auto: StandAutoItem[] };
export type StandAnswer = { kind: "option"; option: number } | { kind: "done" } | { kind: "text"; text: string; attachments?: FileAttachmentPayload[] };

const STAND_QUESTION_ID_PREFIX = "waiting.";

/** The id of the card of `ao notify-user --waiting`, one per orchestrator. */
export const standQuestionId = (sessionId: string) => `${STAND_QUESTION_ID_PREFIX}${sessionId}`;
export const isStandQuestion = (item: { id: string }) => item.id.startsWith(STAND_QUESTION_ID_PREFIX);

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
	return {
		items: data.items.map((item) => ({ ...item, hostId })),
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

export function refreshStand(queryClient: QueryClient): Promise<void> {
	return queryClient.invalidateQueries({ queryKey: allStandQueryKey });
}

/**
 * Whether an item still needs the user: unanswered, or answered without knowing
 * that the answer arrived.
 */
export const stillWaits = (item: StandItem) => !item.answeredAt || item.unconfirmed;

export const standItemKey = (item: StandItem) => `${item.hostId}:${item.projectId}:${item.id}`;
export const standAutoKey = (item: StandAutoItem) => `${item.hostId}:${item.kind}:${item.projectId}:${item.key}`;

/**
 * How many things wait on the user: the one count of Home, the Stand rail and
 * its tab. Waiting on the user are the unanswered items an orchestrator set (its
 * notify-user question among them) and the derived ones: an approval or question
 * of a worker or orchestrator, a usage-limit prompt, an Autopilot parked item.
 *
 * A rail that lists its project's workers itself passes `liveWorkers`, the
 * number of them that wait, in place of the Stand's slightly older entries.
 */
export function standWaitingCount({ items, auto }: Pick<StandData, "items" | "auto">, liveWorkers?: number): number {
	const open = items.filter((item) => item.group === "you" && stillWaits(item)).length;
	const derived = auto.filter((item) => item.group === "you" && (liveWorkers === undefined || item.kind !== "worker")).length;
	return open + derived + (liveWorkers ?? 0);
}

/** The newest first: what was just asked is what the user is looking for. */
export function sortStandItems(items: StandItem[]): StandItem[] {
	const settled = (item: StandItem) => (stillWaits(item) ? 0 : 1);
	return [...items].sort((a, b) => settled(a) - settled(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
