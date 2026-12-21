import { useQuery } from "@tanstack/react-query";
import { getJiraConnection, jiraQueryKeys } from "../lib/jira";

/** Whether the project is connected to Jira. Never carries the API token. */
export function useJiraConnection(projectId: string | undefined, hostId?: string, enabled = true) {
	return useQuery({
		queryKey: jiraQueryKeys.connection(projectId ?? "", hostId),
		queryFn: () => getJiraConnection(projectId ?? "", hostId),
		enabled: enabled && Boolean(projectId),
		staleTime: 30_000,
		retry: false,
	});
}
