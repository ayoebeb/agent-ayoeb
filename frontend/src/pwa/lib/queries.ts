import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { withAttachmentReferences } from "../../renderer/components/chat/messageAttachments";
import { sortStandItems, type StandAnswer, type StandAutoItem, type StandData, type StandItem } from "../../renderer/lib/stand-model";
import { type AttachmentInput, type ConversationMessage, type ConversationSnapshot, type SessionView, type ProjectSummary, type StandResponse } from "./api";
import { newId } from "./uuid";
import { useAppSession } from "./session-context";
import { useLiveInterval } from "./tab-active";

/** This phone only talks to the PC it was loaded from, which the Stand calls "local". */
const LOCAL = "local";

/** Re-renders on a timer, for "5m ago" labels. */
export function useNow(intervalMs = 30_000): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const id = window.setInterval(() => setNow(Date.now()), intervalMs);
		return () => window.clearInterval(id);
	}, [intervalMs]);
	return now;
}

/** Whether the PC answers; asked every few seconds while the app is open. Undefined until the first answer. */
export function usePcOnline(): boolean | undefined {
	const { api } = useAppSession();
	const { data } = useQuery({
		queryKey: ["pc-online"],
		queryFn: () => api.probe(),
		refetchInterval: 8_000,
		retry: false,
		networkMode: "always",
	});
	return data;
}

export function useStand() {
	const { api } = useAppSession();
	const every = useLiveInterval(10_000);
	return useQuery({
		queryKey: ["stand"],
		queryFn: async (): Promise<StandData> => {
			const data = await api.get<StandResponse>("/api/v1/stand");
			return {
				items: sortStandItems(data.items.map((item) => ({ ...item, hostId: LOCAL }) as StandItem)),
				auto: data.auto.map((item) => ({ ...item, hostId: LOCAL }) as StandAutoItem),
			};
		},
		refetchInterval: every,
		networkMode: "always",
	});
}

const standPath = (item: StandItem, action: "answer" | "dismiss" | "keep") =>
	`/api/v1/stand/projects/${encodeURIComponent(item.projectId)}/items/${encodeURIComponent(item.id)}/${action}`;

/** The answer, dismissal or keep of one Stand item. It names the version the person saw. */
export function useStandAction() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const done = () => queryClient.invalidateQueries({ queryKey: ["stand"] });
	return {
		answer: useMutation({
			mutationFn: ({ item, answer, attachments }: { item: StandItem; answer: StandAnswer | { kind: "text"; text: string }; attachments?: AttachmentInput[] }) =>
				api.post(
					standPath(item, "answer"),
					{ ...answer, ...(attachments?.length ? { attachments } : {}), revision: item.revision },
					attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
				),
			onSuccess: done,
		}),
		keep: useMutation({
			mutationFn: (item: StandItem) => api.post(standPath(item, "keep"), { revision: item.revision }),
			onSuccess: done,
		}),
		dismiss: useMutation({
			mutationFn: (item: StandItem) => api.post(standPath(item, "dismiss"), { revision: item.revision }),
			onSuccess: done,
		}),
	};
}

export function useProjects() {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["projects"],
		queryFn: async () => (await api.get<{ projects: ProjectSummary[] }>("/api/v1/projects")).projects,
		staleTime: 60_000,
		networkMode: "always",
	});
}

/** One orchestrator per project: the chats the phone lists. */
export function useOrchestrators() {
	const { api } = useAppSession();
	const every = useLiveInterval(15_000);
	return useQuery({
		queryKey: ["orchestrators"],
		queryFn: async () => (await api.get<{ sessions: SessionView[] }>("/api/v1/orchestrators")).sessions.filter((session) => !session.isTerminated),
		refetchInterval: every,
		networkMode: "always",
	});
}

const sessionPath = (sessionId: string) => `/api/v1/sessions/${encodeURIComponent(sessionId)}`;

/** The newest message of a chat, for its row in the list. */
export function useLastMessage(sessionId: string) {
	const { api } = useAppSession();
	const every = useLiveInterval(15_000);
	return useQuery({
		queryKey: ["last-message", sessionId],
		// null, not undefined: a chat with no messages is an answer, and React Query treats undefined as an error.
		queryFn: async (): Promise<ConversationMessage | null> => {
			const snapshot = await api.get<ConversationSnapshot>(`${sessionPath(sessionId)}/conversation`, { limit: 1 });
			return [...snapshot.messages].sort((a, b) => b.sequence - a.sequence)[0] ?? null;
		},
		refetchInterval: every,
		networkMode: "always",
	});
}

/** An open chat. It is read again every few seconds, which is what makes it live on a phone. */
export function useConversation(sessionId: string) {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: ["conversation", sessionId],
		queryFn: async () => {
			// Every few seconds only the newest message is asked for (a few hundred bytes). The 80
			// messages (up to over a megabyte) come again only when that message, or what the chat
			// is doing, differs from what the phone has. A message still being written changes its
			// text and revision, so streaming shows as before.
			const probe = await api.get<ConversationSnapshot>(`${sessionPath(sessionId)}/conversation`, { limit: 1 });
			const last = [...probe.messages].sort((a, b) => b.sequence - a.sequence)[0];
			const mark = last ? `${last.id}:${last.revision}:${last.text.length}:${last.streaming}:${probe.controller}` : `none:${probe.controller}`;
			const have = queryClient.getQueryData<ConversationSnapshot & { mark?: string }>(["conversation", sessionId]);
			if (have && have.mark === mark) return have;
			const snapshot = await api.get<ConversationSnapshot>(`${sessionPath(sessionId)}/conversation`, { limit: 80 });
			return { ...snapshot, messages: [...snapshot.messages].sort((a, b) => a.sequence - b.sequence), mark };
		},
		refetchInterval: 2_500,
		networkMode: "always",
	});
}

/** The name of a chat opened from a link, which no list gave a title for. */
export function useSessionTitle(sessionId: string, enabled: boolean) {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["session", sessionId],
		queryFn: async () => {
			const { session } = await api.get<{ session: SessionView }>(sessionPath(sessionId));
			return session.displayName || session.projectId || session.id;
		},
		enabled,
		staleTime: 60_000,
		retry: false,
		networkMode: "always",
	});
}

/** A photo or a file to send with a message. Photos travel inside the message, other files are put in the workspace first. */
export type Outgoing = { kind: "image"; image: AttachmentInput } | { kind: "file"; name: string; file: AttachmentInput };

export function useSendMessage(sessionId: string) {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ text, attachments = [] }: { text: string; attachments?: Outgoing[] }) => {
			const images = attachments.flatMap((entry) => (entry.kind === "image" ? [entry.image] : []));
			const files = attachments.flatMap((entry) => (entry.kind === "file" ? [entry.file] : []));
			// Files first: the message names the places they were put in, so the agent can open them.
			let body = text || (images.length > 0 && files.length === 0 ? "(photo)" : text);
			if (files.length > 0) {
				const staged = await api.post<{ paths: string[] }>(`${sessionPath(sessionId)}/attachments`, { attachments: files });
				body = withAttachmentReferences(text, staged.paths);
			}
			return api.post(
				`${sessionPath(sessionId)}/conversation/messages`,
				{ text: body, clientMessageId: newId(), ...(images.length ? { attachments: images } : {}) },
				images.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
			);
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["conversation", sessionId] }),
	});
}

export function useWorkers() {
	const { api } = useAppSession();
	const every = useLiveInterval(10_000);
	return useQuery({
		queryKey: ["workers"],
		queryFn: async () => {
			const { sessions } = await api.get<{ sessions: SessionView[] }>("/api/v1/sessions", { active: true, kind: "worker" });
			return sessions.filter((session) => session.kind === "worker" && !session.isTerminated);
		},
		refetchInterval: every,
		networkMode: "always",
	});
}

/** Starts a worker on a project with a written task. */
export function useStartTask() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ projectId, brief }: { projectId: string; brief: string }) =>
			api.post<{ workerId?: string }>("/api/v1/orchestrators/delegate", { projectId, brief, mode: "chat", clientRequestId: newId() }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workers"] }),
	});
}
