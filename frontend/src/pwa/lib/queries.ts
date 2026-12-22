import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { sortStandItems, type StandAnswer, type StandAutoItem, type StandData, type StandItem } from "../../renderer/lib/stand-model";
import { probePc, type AttachmentInput, type ConversationMessage, type ConversationSnapshot, type SessionView, type ProjectSummary, type StandResponse } from "./api";
import { useAppSession } from "./session-context";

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
	const { data } = useQuery({
		queryKey: ["pc-online"],
		queryFn: () => probePc(),
		refetchInterval: 8_000,
		retry: false,
		networkMode: "always",
	});
	return data;
}

export function useStand() {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["stand"],
		queryFn: async (): Promise<StandData> => {
			const data = await api.get<StandResponse>("/api/v1/stand");
			return {
				items: sortStandItems(data.items.map((item) => ({ ...item, hostId: LOCAL }) as StandItem)),
				auto: data.auto.map((item) => ({ ...item, hostId: LOCAL }) as StandAutoItem),
			};
		},
		refetchInterval: 10_000,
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
	return useQuery({
		queryKey: ["orchestrators"],
		queryFn: async () => (await api.get<{ sessions: SessionView[] }>("/api/v1/orchestrators")).sessions.filter((session) => !session.isTerminated),
		refetchInterval: 15_000,
		networkMode: "always",
	});
}

const sessionPath = (sessionId: string) => `/api/v1/sessions/${encodeURIComponent(sessionId)}`;

/** The newest message of a chat, for its row in the list. */
export function useLastMessage(sessionId: string) {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["last-message", sessionId],
		queryFn: async (): Promise<ConversationMessage | undefined> => {
			const snapshot = await api.get<ConversationSnapshot>(`${sessionPath(sessionId)}/conversation`, { limit: 1 });
			return [...snapshot.messages].sort((a, b) => b.sequence - a.sequence)[0];
		},
		refetchInterval: 15_000,
		networkMode: "always",
	});
}

/** An open chat. It is read again every few seconds, which is what makes it live on a phone. */
export function useConversation(sessionId: string) {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["conversation", sessionId],
		queryFn: async () => {
			const snapshot = await api.get<ConversationSnapshot>(`${sessionPath(sessionId)}/conversation`, { limit: 80 });
			return { ...snapshot, messages: [...snapshot.messages].sort((a, b) => a.sequence - b.sequence) };
		},
		refetchInterval: 2_500,
		networkMode: "always",
	});
}

export function useSendMessage(sessionId: string) {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (text: string) => api.post(`${sessionPath(sessionId)}/conversation/messages`, { text, clientMessageId: crypto.randomUUID() }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["conversation", sessionId] }),
	});
}

export function useWorkers() {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["workers"],
		queryFn: async () => {
			const { sessions } = await api.get<{ sessions: SessionView[] }>("/api/v1/sessions", { active: true, kind: "worker" });
			return sessions.filter((session) => session.kind === "worker" && !session.isTerminated);
		},
		refetchInterval: 10_000,
		networkMode: "always",
	});
}

/** Starts a worker on a project with a written task. */
export function useStartTask() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ projectId, brief }: { projectId: string; brief: string }) =>
			api.post<{ workerId?: string }>("/api/v1/orchestrators/delegate", { projectId, brief, mode: "chat", clientRequestId: crypto.randomUUID() }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workers"] }),
	});
}
