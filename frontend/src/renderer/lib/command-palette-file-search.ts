import { apiErrorException } from "./api-error-exception";
import { apiClient } from "./api-client";
import { clientForSessionHost } from "./host-clients";
import { sessionWorkspaceSearchQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import type { WorkspaceFileSearchItem, WorkspaceFileSearchTarget } from "./command-palette";

export const COMMAND_PALETTE_FILE_SEARCH_LIMIT = 20;

export type CommandPaletteFileSearchResponse = {
	results: WorkspaceFileSearchItem[];
	truncated: boolean;
};

type CommandPaletteFileSearchArgs = {
	target: WorkspaceFileSearchTarget;
	query: string;
	errorMessage: string;
};

type CommandPaletteFileSearchQueryOptions = {
	queryKey: readonly unknown[];
	queryFn: (context?: { signal?: AbortSignal }) => Promise<CommandPaletteFileSearchResponse>;
	retry?: (failureCount: number, error: Error) => boolean;
};

function normalizeSearchResponse(response: {
	results: Array<{ path: string; status?: string; binary?: boolean }>;
	truncated: boolean;
}): CommandPaletteFileSearchResponse {
	return {
		results: response.results.map((result) => ({
			path: result.path,
			...(result.status ? { status: result.status } : {}),
			...(result.binary !== undefined ? { binary: result.binary } : {}),
		})),
		truncated: response.truncated,
	};
}

export function commandPaletteFileSearchAvailable(target: WorkspaceFileSearchTarget | undefined): boolean {
	return Boolean(target);
}

export function commandPaletteFileSearchQueryOptions(
	args: CommandPaletteFileSearchArgs,
): CommandPaletteFileSearchQueryOptions {
	const { target } = args;
	const options = sessionWorkspaceSearchQueryOptions(
		target.sessionId,
		args.query,
		args.errorMessage,
		target.hostId,
		COMMAND_PALETTE_FILE_SEARCH_LIMIT,
	);
	return {
		...options,
		queryFn: async (context: { signal?: AbortSignal } = {}) =>
			normalizeSearchResponse(await options.queryFn(context)),
	};
}

// A match inside a hit's text is wrapped in these, as the daemon's search does.
const MATCH_START = "\u0002";
const MATCH_END = "\u0003";

/** text with each case-insensitive occurrence of query wrapped in the match markers. */
export function markSearchMatches(text: string, query: string): string {
	const needle = query.trim().toLowerCase();
	if (!needle) return text;
	const lower = text.toLowerCase();
	// Lower-casing can change a length; such text is shown unmarked.
	if (lower.length !== text.length) return text;
	let marked = "";
	let from = 0;
	for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
		marked += text.slice(from, at) + MATCH_START + text.slice(at, at + needle.length) + MATCH_END;
		from = at + needle.length;
	}
	return marked + text.slice(from);
}

/**
 * Lines inside a session's files, as the daemon lists them.
 */
export function commandPaletteContentSearchQueryOptions(
	target: WorkspaceFileSearchTarget,
	query: string,
	errorMessage: string,
) {
	return {
		queryKey: ["palette-content-search", target.hostId ?? "", target.sessionId, query] as const,
		queryFn: async ({ signal }: { signal?: AbortSignal } = {}): Promise<{ results: Array<{ path: string; line: number; text: string }> }> => {
			const { data, error } = await clientForSessionHost(target.hostId).GET("/api/v1/sessions/{sessionId}/workspace/search/content", {
				params: { path: { sessionId: target.sessionId }, query: { query } },
				signal,
			});
			if (error) throw apiErrorException(error, errorMessage);
			if (!data) throw new Error(errorMessage);
			return data;
		},
	};
}

/** Messages across this machine's chats. */
export function commandPaletteChatSearchQueryOptions(query: string, errorMessage: string) {
	return {
		queryKey: ["palette-chat-search", query] as const,
		queryFn: async ({ signal }: { signal?: AbortSignal } = {}) => {
			const { data, error } = await apiClient.GET("/api/v1/conversations/search", {
				params: { query: { query } },
				signal,
			});
			if (error) throw apiErrorException(error, errorMessage);
			if (!data) throw new Error(errorMessage);
			return data;
		},
	};
}
