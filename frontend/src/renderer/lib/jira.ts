import type { components } from "../../api/schema";
import { apiErrorCode, apiErrorMessage } from "./api-client";
import { clientForSessionHost } from "./host-clients";
import { markApiError } from "./reported-errors";

export type JiraConnection = components["schemas"]["JiraConnection"];
export type JiraConnectInput = components["schemas"]["JiraConnectRequest"];
export type JiraTestResult = components["schemas"]["JiraTestResult"];

export const jiraQueryKeys = {
	connection: (projectId: string, hostId?: string) => ["jira", "connection", hostId ?? "local", projectId] as const,
};

/** A failed Jira request, with the daemon's stable code. It never carries the API token. */
export class JiraRequestError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
		this.name = "JiraRequestError";
		markApiError(this);
	}
}

function toError(error: unknown, status: number): JiraRequestError {
	return new JiraRequestError(apiErrorMessage(error, `Jira request failed (${status})`), status, apiErrorCode(error));
}

type Result<T> = { data?: T; error?: unknown; response: { status: number } };

function unwrap<T>({ data, error, response }: Result<T>): T {
	if (error !== undefined || data === undefined) throw toError(error, response.status);
	return data;
}

export async function getJiraConnection(projectId: string, hostId?: string): Promise<JiraConnection> {
	return unwrap(await clientForSessionHost(hostId).GET("/api/v1/projects/{id}/jira", { params: { path: { id: projectId } } }));
}

export async function connectJira(projectId: string, input: JiraConnectInput, hostId?: string): Promise<JiraConnection> {
	return unwrap(await clientForSessionHost(hostId).PUT("/api/v1/projects/{id}/jira", { params: { path: { id: projectId } }, body: input }));
}

export async function testJira(projectId: string, input: JiraConnectInput, hostId?: string): Promise<JiraTestResult> {
	return unwrap(await clientForSessionHost(hostId).POST("/api/v1/projects/{id}/jira/test", { params: { path: { id: projectId } }, body: input }));
}

export async function disconnectJira(projectId: string, hostId?: string): Promise<void> {
	unwrap(await clientForSessionHost(hostId).DELETE("/api/v1/projects/{id}/jira", { params: { path: { id: projectId } } }));
}

/**
 * Whether two Jira site addresses name the same site, the way the daemon reads
 * them: scheme and host, case-insensitive, any path ignored. The daemon only reuses
 * a saved API token for the site and email it was saved for.
 */
export function sameJiraSite(a: string, b: string): boolean {
	const origin = (raw: string): string => {
		const text = raw.trim();
		try {
			return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).origin.toLowerCase();
		} catch {
			return text.toLowerCase();
		}
	};
	return origin(a) === origin(b);
}
