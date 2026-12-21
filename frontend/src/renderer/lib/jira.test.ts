import { beforeEach, describe, expect, it, vi } from "vitest";

const { getMock, postMock, putMock, deleteMock } = vi.hoisted(() => ({
	getMock: vi.fn(),
	postMock: vi.fn(),
	putMock: vi.fn(),
	deleteMock: vi.fn(),
}));

vi.mock("./host-clients", () => ({
	clientForSessionHost: () => ({ GET: getMock, POST: postMock, PUT: putMock, DELETE: deleteMock }),
}));

import { connectJira, disconnectJira, getJiraConnection, JiraRequestError, sameJiraSite, testJira } from "./jira";

beforeEach(() => {
	for (const mock of [getMock, postMock, putMock, deleteMock]) mock.mockReset();
});

describe("Jira API calls", () => {
	it("reads the connection for a project through the typed client", async () => {
		getMock.mockResolvedValueOnce({ data: { connected: true }, response: { status: 200 } });
		await expect(getJiraConnection("yoobi-app")).resolves.toEqual({ connected: true });
		expect(getMock).toHaveBeenCalledWith("/api/v1/projects/{id}/jira", { params: { path: { id: "yoobi-app" } } });
	});

	it("sends the connection form, test and disconnect to the project's routes", async () => {
		const input = { siteUrl: "yoobi.atlassian.net", email: "ada@example.com", apiToken: "secret-token", projectKey: "YIA" };
		putMock.mockResolvedValueOnce({ data: { connected: true }, response: { status: 200 } });
		await connectJira("yoobi-app", input);
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}/jira", { params: { path: { id: "yoobi-app" } }, body: input });

		postMock.mockResolvedValueOnce({ data: { accountName: "Ada", jql: "x", ticketCount: 3 }, response: { status: 200 } });
		await testJira("yoobi-app", input);
		expect(postMock).toHaveBeenCalledWith("/api/v1/projects/{id}/jira/test", { params: { path: { id: "yoobi-app" } }, body: input });

		deleteMock.mockResolvedValueOnce({ data: { status: "ok" }, response: { status: 200 } });
		await disconnectJira("yoobi-app");
		expect(deleteMock).toHaveBeenCalledWith("/api/v1/projects/{id}/jira", { params: { path: { id: "yoobi-app" } } });
	});

	it("turns an error envelope into a JiraRequestError carrying its code and status", async () => {
		getMock.mockResolvedValueOnce({ error: { code: "JIRA_AUTH_FAILED", message: "Jira rejected the email or API token." }, response: { status: 422 } });
		const error = await getJiraConnection("yoobi-app").catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(JiraRequestError);
		expect(error).toMatchObject({ code: "JIRA_AUTH_FAILED", status: 422, message: "Jira rejected the email or API token." });
	});
});

describe("sameJiraSite", () => {
	it("compares sites the way the daemon does, so a saved token is kept only for the same site", () => {
		expect(sameJiraSite("https://yoobi.atlassian.net", "yoobi.atlassian.net")).toBe(true);
		expect(sameJiraSite("https://yoobi.atlassian.net/", "HTTPS://YOOBI.Atlassian.net/jira/software/projects/YIA/boards/1")).toBe(true);
		expect(sameJiraSite("https://yoobi.atlassian.net", "https://other.atlassian.net")).toBe(false);
		expect(sameJiraSite("http://127.0.0.1:47810", "http://127.0.0.1:47811")).toBe(false);
		expect(sameJiraSite("http://127.0.0.1:47810", "https://127.0.0.1:47810")).toBe(false);
	});
});
