import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { StrictMode } from "react";
import { vi } from "vitest";
import { App } from "./App";
import type { ConversationMessage, ConversationSnapshot, ProjectSummary, SessionView, StandResponse } from "./lib/api";

export type Call = { method: string; path: string; url: string; query: URLSearchParams; body: Record<string, unknown> | undefined; headers: Headers };
type Reply = unknown | ((call: Call) => unknown);

/**
 * A fake PC: answers the daemon's routes the phone app uses. A key is
 * "METHOD /path"; a function reply sees the request, and a reply of
 * `{ __status: 401 }` is an error answer. Returns every request it saw.
 */
export function fakePc(routes: Record<string, Reply>): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			const raw = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			const call: Call = { method, path: url.pathname, url: url.toString(), query: url.searchParams, body: raw, headers: new Headers(init?.headers) };
			if (url.pathname !== "/api/v1/identity") calls.push(call);
			const route = routes[`${method} ${url.pathname}`];
			if (route === undefined) return new Response(JSON.stringify({ code: "ROUTE_NOT_FOUND", message: "no such route" }), { status: 404 });
			const body = typeof route === "function" ? (route as (call: Call) => unknown)(call) : route;
			// A reply that is already a Response is a file (or an error) sent as it is.
			if (body instanceof Response) return body;
			const status = (body as { __status?: number } | undefined)?.__status;
			if (status) return new Response(JSON.stringify({ code: "BAD_PASSWORD", message: "missing or invalid connection password" }), { status });
			return new Response(JSON.stringify(body ?? {}), { status: 200, headers: { "Content-Type": "application/json" } });
		}),
	);
	return calls;
}

/** A file as the PC sends it. */
export const fileReply = (content: string, type: string) => new Response(content, { status: 200, headers: { "Content-Type": type } });

/** An error answer in the daemon's envelope. */
export const errorReply = (status: number, code: string, message: string) =>
	new Response(JSON.stringify({ code, message }), { status, headers: { "Content-Type": "application/json" } });

export function renderApp({ strict = false }: { strict?: boolean } = {}) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
	const app = (
		<QueryClientProvider client={queryClient}>
			<App />
		</QueryClientProvider>
	);
	// The phone gets the same double mounting in a development build: views must survive it.
	// The client comes back too, so a test can make the phone ask the PC again.
	return Object.assign(render(strict ? <StrictMode>{app}</StrictMode> : app), { queryClient });
}

const NOW = "2026-12-22T10:00:00Z";

export function standItem(overrides: Record<string, unknown> = {}): StandResponse["items"][number] {
	return {
		projectId: "mer",
		projectName: "Mer",
		sessionId: "mer-orch",
		id: "merge-42",
		group: "you",
		category: "decide",
		title: "Merge the login fix?",
		detail: "The fix is reviewed and CI is green.\nMerging closes the issue.",
		who: "mer-orch",
		link: "",
		options: [{ label: "Ship it", recommended: true }, { label: "Wait a day", recommended: false }],
		command: "",
		confirm: false,
		answer: "",
		createdAt: NOW,
		updatedAt: NOW,
		revision: "r1",
		unconfirmed: false,
		...overrides,
	} as StandResponse["items"][number];
}

export function session(overrides: Record<string, unknown> = {}): SessionView {
	return {
		id: "mer-1",
		kind: "worker",
		projectId: "mer",
		displayName: "Fix login",
		status: "working",
		displayStatus: "Working",
		isTerminated: false,
		lastEventAt: NOW,
		createdAt: NOW,
		updatedAt: NOW,
		prs: [],
		...overrides,
	} as unknown as SessionView;
}

export const project = (id = "mer", name = "Mer"): ProjectSummary => ({ id, name, path: `C:/${id}`, kind: "single_repo", sessionPrefix: id, folderMissing: false });

export function message(sequence: number, role: "user" | "assistant", text: string): ConversationMessage {
	return { kind: "message", id: `m${sequence}`, sequence, revision: 1, role, origin: role === "user" ? "human" : "provider", text, editAvailable: false, streaming: false, createdAt: NOW };
}

export function snapshot(messages: ConversationMessage[]): ConversationSnapshot {
	return { sessionId: "mer-orch", conversationId: "c1", controller: "ready", messages, turns: [], activities: [] } as unknown as ConversationSnapshot;
}
