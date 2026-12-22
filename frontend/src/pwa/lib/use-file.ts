import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { components } from "../../api/schema";
import { createWorkspaceFileLookup } from "../../renderer/lib/workspace-file-path";
import { loadFile, MAX_FILE_BYTES, type FileRef } from "./files";
import { useAppSession } from "./session-context";

/** A file for the viewer or an inline picture. It lives in memory only, for a short while. */
export function useLoadedFile(ref: FileRef | undefined, maxBytes = MAX_FILE_BYTES) {
	const { api } = useAppSession();
	const line = ref?.source === "workspace" ? ref.line : undefined;
	return useQuery({
		queryKey: ["file", ref?.source, ref?.sessionId, ref?.path, maxBytes],
		queryFn: async () => ({ ...(await loadFile(api, ref!, maxBytes)), line }),
		enabled: ref !== undefined,
		staleTime: 30_000,
		gcTime: 30_000,
		retry: false,
		networkMode: "always",
	});
}

type WorkspaceFiles = components["schemas"]["ListWorkspaceFilesResponse"];

/** The file names of a chat's workspace, so a bare `README.md` in a message can open. Empty until the PC answers. */
export function useWorkspaceLookup(sessionId: string | undefined) {
	const { api } = useAppSession();
	const files = useQuery({
		queryKey: ["workspace-files", sessionId],
		queryFn: async () => (await api.get<WorkspaceFiles>(`/api/v1/sessions/${encodeURIComponent(sessionId!)}/workspace/files`)).files.map((file) => file.path),
		enabled: Boolean(sessionId),
		staleTime: 60_000,
		retry: false,
		networkMode: "always",
	});
	return useMemo(() => (files.data ? createWorkspaceFileLookup(files.data) : undefined), [files.data]);
}
