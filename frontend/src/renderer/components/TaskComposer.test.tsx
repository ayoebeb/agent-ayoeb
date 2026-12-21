import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	realPermissionDiscovery: false,
	delete: vi.fn(),
	get: vi.fn(),
	post: vi.fn(),
	remoteGet: vi.fn(),
	remotePost: vi.fn(),
	remoteDelete: vi.fn(),
	connectedHostIds: ["box-a"],
	capture: vi.fn(),
	ensureReadiness: vi.fn(),
	ensureTargetedReadiness: vi.fn(),
	agentValues: [] as string[],
	agentCatalog: undefined as { agents: ReturnType<typeof import("../test/agent-readiness-fixtures").agentReadiness>[] } | undefined,
	cloudProjects: [] as Array<{ id: string; displayName: string; repositoryUrl: string; defaultBranch: string; config: Record<string, unknown> }>,
	cloudCreateSession: vi.fn(),
	cloudDeleteSession: vi.fn(),
	cloudRenameSession: vi.fn(),
	cloudSendSessionMessage: vi.fn(),
	cloudGetSession: vi.fn(),
	cloudOfferingLoaded: false,
	cloudDefaultProvider: "",
	cloudListUserAgentModels: vi.fn(),
	cloudListProviderConnections: vi.fn(),
	cloudChatHarnesses: ["claude-code", "codex", "cursor"],
	cloudOrgId: "org-1",
	cloudBaseUrl: "https://cloud-a.example.test",
	cloudUserId: "user-1",
}));

vi.mock("../hooks/useChatPermissionModes", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useChatPermissionModes")>();
	return {
		...actual,
		useChatPermissionModesQuery: (host: string | undefined, harness: string | undefined) => h.realPermissionDiscovery
			? actual.useChatPermissionModesQuery(host, harness)
			: { data: harness ? new Map([[harness, harness === "kimi" ? ["default"] : ["default", "accept-edits", "auto", "bypass-permissions"]]]) : undefined, isPending: false },
	};
});

vi.mock("../hooks/useAgentReadinessQuery", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useAgentReadinessQuery")>();
	return {
		...actual,
		ensureAgentReadiness: h.ensureTargetedReadiness,
		useAgentReadinessQuery: () => ({ data: h.agentCatalog, isFetching: false, isSuccess: h.agentCatalog !== undefined }),
		useEnsureAgentReadiness: h.ensureReadiness,
	};
});

vi.mock("./CreateProjectAgentSheet", () => ({
	RequiredAgentField: ({
		value,
		onChange,
		triggerClassName,
		disabled,
		manageView,
	}: {
		value: string;
		onChange: (value: string) => void;
		triggerClassName?: string;
		disabled?: boolean;
		manageView?: "local" | "cloud";
	}) => {
		h.agentValues.push(value);
		return (
			<button
				type="button"
				aria-label="Agent"
				className={triggerClassName}
				data-testid="agent-field"
				data-value={value}
				data-manage-view={manageView}
				disabled={disabled}
				onClick={() => onChange(value === "codex" ? "claude-code" : "codex")}
			/>
		);
	},
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		DELETE: h.delete,
		GET: h.get,
		POST: h.post,
	},
	apiErrorCode: (error: { code?: string }) => error?.code,
	apiErrorMessage: (error: { message?: string }, fallback = "err") => error?.message ?? fallback,
}));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (host?: string) => ({ GET: host ? h.remoteGet : h.get }),
	clientForHost: () => ({ GET: h.remoteGet, POST: h.remotePost, DELETE: h.remoteDelete }),
	connectedHosts: () => h.connectedHostIds,
	subscribeConnectedHosts: () => () => undefined,
}));

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: h.capture }));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useCloudProjectsQuery: () => ({ data: h.cloudProjects }),
	cloudProjectsQueryKey: ["cloud-projects"] as const,
	useCloudSessionsQuery: () => ({ data: [] }),
	cloudSessionsQueryKey: ["cloud-sessions"] as const,
	seedCreatedFreestyleSession: vi.fn(),
}));

vi.mock("../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ org: { id: h.cloudOrgId } }),
}));

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		baseUrl: h.cloudBaseUrl,
		userId: h.cloudUserId,
		client: {
			createSession: h.cloudCreateSession, listUserAgentModels: h.cloudListUserAgentModels, listUserProviderConnections: h.cloudListProviderConnections,
			deleteSession: h.cloudDeleteSession, renameSession: h.cloudRenameSession, sendSessionMessage: h.cloudSendSessionMessage, getSession: h.cloudGetSession,
		},
	}),
}));

vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ chatHarnesses: h.cloudChatHarnesses, loaded: h.cloudOfferingLoaded, defaultProvider: h.cloudDefaultProvider }),
}));

import { TaskComposer, useTaskLaunch } from "./TaskComposer";
import { CloudCpError } from "../lib/cloud-cp";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { AGENT_OPTIONS, agentLabel } from "../lib/agent-options";
import { agentReadinessQueryKey } from "../hooks/useAgentReadinessQuery";
import { cacheAgentModels, clearCachedAgentModels } from "../lib/agent-model-cache";
import { useUiStore } from "../stores/ui-store";

function Wrap({ children, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }) }: {
	children: ReactNode;
	queryClient?: QueryClient;
}) {
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const task = () => screen.getByRole("textbox", { name: "Task" });
const startTask = () => screen.getByRole("button", { name: "Start task" });
const localModelReads = () => h.get.mock.calls.filter(([path]) => String(path).includes("/models"));

/** The bodies of the local tasks delegated so far. */
const delegated = () => h.post.mock.calls
	.filter(([path]) => path === "/api/v1/orchestrators/delegate")
	.map(([, init]) => (init as { body: Record<string, unknown> }).body);

async function waitForTaskReady() {
	await waitFor(() => expect(startTask()).toBeEnabled());
}

beforeEach(() => {
	h.realPermissionDiscovery = false;
	useUiStore.setState({ developerMode: true, remoteHosts: true });
	h.agentCatalog = { agents: AGENT_OPTIONS.map((id) => agentReadiness(id, agentLabel(id))) };
	// An older control plane, unless a test says otherwise.
	h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("404 page not found", { status: 404 }));
	h.cloudListProviderConnections.mockRejectedValue(new CloudCpError("Signed out", { status: 401 }));
	h.get.mockImplementation(async (path: string) => {
		if (path.includes("/models")) {
			return {
				data: {
					agent: "codex",
					selectionMode: "text",
					models: [],
					allowCustom: true,
					refreshRecommended: false,
				},
			};
		}
		return { data: { status: "ok", project: { config: {} } } };
	});
});

afterEach(() => {
	cleanup();
	useUiStore.setState({ developerMode: false, remoteHosts: false });
	h.delete.mockReset();
	h.get.mockReset();
	h.post.mockReset();
	h.remoteGet.mockReset();
	h.remotePost.mockReset();
	h.remotePost.mockResolvedValue({ data: {} });
	h.remoteDelete.mockReset();
	h.capture.mockReset();
	h.ensureReadiness.mockReset();
	h.ensureTargetedReadiness.mockReset();
	h.agentCatalog = undefined;
	h.cloudProjects.length = 0;
	h.cloudCreateSession.mockReset();
	h.cloudDeleteSession.mockReset().mockResolvedValue(undefined);
	h.cloudRenameSession.mockReset();
	h.cloudSendSessionMessage.mockReset();
	h.cloudGetSession.mockReset();
	h.cloudOfferingLoaded = false;
	h.cloudDefaultProvider = "";
	window.localStorage.removeItem("ao.cloudPreparedSessions.v1");
	h.cloudListUserAgentModels.mockReset();
	h.cloudListProviderConnections.mockReset();
	h.cloudChatHarnesses = ["claude-code", "codex", "cursor"];
	h.cloudOrgId = "org-1";
	h.cloudBaseUrl = "https://cloud-a.example.test";
	h.cloudUserId = "user-1";
	vi.unstubAllGlobals();
	h.agentValues.length = 0;
	window.localStorage.removeItem("ao.taskComposer.preferences.v1");
	clearCachedAgentModels("codex");
});

describe("TaskComposer", () => {
	it("requires a named branch and a second Start before retrying a checked out branch", async () => {
		let delegates = 0;
		h.post.mockImplementation(async (path: string) => {
			if (path !== "/api/v1/orchestrators/delegate") return { data: {} };
			delegates += 1;
			return delegates === 1
				? { error: { code: "BRANCH_CHECKED_OUT_ELSEWHERE", message: "Branch is in use" } }
				: { data: { workerId: "new-task" } };
		});
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Fix branch conflict" } });
		fireEvent.click(startTask());
		const choose = await screen.findByRole("button", { name: "Choose new branch" });
		expect(choose).toBeDisabled();
		fireEvent.change(screen.getByRole("textbox", { name: "New branch name" }), { target: { value: "ao/new-task" } });
		fireEvent.click(choose);
		expect(await screen.findByRole("status")).toHaveTextContent("Branch ao/new-task selected for your next task.");
		expect(delegates).toBe(1);
		fireEvent.click(startTask());
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("new-task"));
		const requests = h.post.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate");
		expect(requests[1][1].body.branch).toBe("ao/new-task");
		expect(requests[1][1].body.clientRequestId).not.toBe(requests[0][1].body.clientRequestId);
	});

	it("chooses a ready installed agent when the project has no agent", async () => {
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" }),
			agentReadiness("codex", "Codex"),
		] };
		h.post.mockResolvedValue({ data: { workerId: "ready-worker" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ agent: "codex" }),
		})));
	});

	it("explains why a project without a ready agent cannot start", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByText("No agent is ready. Set one up in Settings.")).toBeInTheDocument();
		expect(startTask()).toBeDisabled();
		expect(h.post).not.toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything());
	});

	it("offers the agent default after a stale saved model is rejected without retrying the spawn", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "available", label: "Available", isDefault: true }], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: { worker: { agentConfig: { model: "retired" } } } } } });
		h.post.mockResolvedValueOnce({ error: { code: "UNSUPPORTED_MODEL", message: "unsupported" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("retired"));
		fireEvent.click(startTask());
		expect(await screen.findByText("The saved model is unavailable. The agent default is selected. Review it and start again.")).toBeInTheDocument();
		expect(h.post).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Available");
	});
	it("offers the agent default after a stale saved effort is rejected without another spawn", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: { model: "gpt-test", effort: "retired" } } } } } });
		h.post.mockResolvedValueOnce({ error: { code: "UNSUPPORTED_EFFORT", message: "unsupported" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByRole("button", { name: "Effort" });
		fireEvent.click(startTask());
		expect(await screen.findByText("The saved effort is unavailable. The agent default is selected. Review it and start again.")).toBeInTheDocument();
		expect(h.post).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Low");
	});
	it("keeps an explicit effort choice when the daemon rejects it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValueOnce({ error: { code: "UNSUPPORTED_EFFORT", message: "unsupported" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		fireEvent.click(startTask());
		expect(await screen.findByText("The selected effort is unavailable. Choose another level before starting.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		expect(h.post).toHaveBeenCalledTimes(1);
	});
	it("explains how to resolve a missing base branch", async () => {
		h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
			? { error: { code: "DEFAULT_BRANCH_UNRESOLVED", message: "unresolved" } }
			: { data: {} });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.click(startTask());
		expect(await screen.findByText("Choose a base branch in project settings, then start again.")).toBeInTheDocument();
	});
	it("does not launch a remote project task without a ready agent", async () => {
		h.agentCatalog = { agents: [] };
		h.remoteGet.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: [] } }
			: { data: { status: "ok", project: { id: "project-a", config: {} } } });
		h.remotePost.mockImplementation(async (path: string) => path === "/api/v1/agents/readiness/ensure"
			? { data: { agents: [] } }
			: { data: {} });
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText("No agent is ready on this host. Configure one there first.");
		expect(startTask()).toBeDisabled();
		expect(h.remotePost.mock.calls.some(([path]) => path === "/api/v1/orchestrators/delegate")).toBe(false);
	});

	it("does not start a remote task with the project's uninstalled default agent", async () => {
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code", { installation: "not_installed" }),
			agentReadiness("opencode", "OpenCode", { authentication: "unknown" }),
		] };
		h.remoteGet.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode"] } }
			: { data: { status: "ok", project: { id: "project-a", config: { worker: { agent: "claude-code" } } } } });
		h.remotePost.mockImplementation(async (path: string) => path === "/api/v1/agents/readiness/ensure"
			? { data: { agents: [
				agentReadiness("claude-code", "Claude Code", { installation: "not_installed" }),
				agentReadiness("opencode", "OpenCode", { authentication: "unknown" }),
			] } }
			: { data: {} });
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toBeEnabled());
		expect(startTask()).toBeDisabled();
		expect(screen.queryByText("No agent is ready on this host. Configure one there first.")).not.toBeInTheDocument();
	});

	it("creates a remote project task through its host, not the local daemon", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode", "OpenCode", { authentication: "unknown" })] };
		const onCreated = vi.fn();
		h.remoteGet.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agent: "opencode", selectionMode: "text", models: [], allowCustom: true } };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode"] } };
			return { data: { status: "ok", project: { id: "project-a", config: { worker: { agent: "opencode" } } } } };
		});
		h.remotePost.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: { agents: [agentReadiness("opencode", "OpenCode", { authentication: "unknown" })] } };
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "" } };
			if (path === "/api/v1/orchestrators/delegate") return { data: { workerId: "remote-task" } };
			return { data: {} };
		});
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(startTask()).toBeEnabled());
		expect(screen.queryByText("No agent is ready on this host. Configure one there first.")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Fix the issue" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("remote-task"));
		expect(h.remotePost).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ projectId: "project-a", brief: "Fix the issue" }),
		}));
		expect(h.post.mock.calls.some(([path]) => path === "/api/v1/orchestrators/delegate")).toBe(false);
	});

	it("reuses a task request id after an uncertain response and changes it with the draft", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode", "OpenCode")] };
		h.remoteGet.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agent: "opencode", selectionMode: "text", models: [], allowCustom: true } };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode"] } };
			return {
				data: {
					status: "ok",
					project: { id: "project-a", config: { worker: { agent: "opencode" } } },
				},
			};
		});
		h.remotePost.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: { agents: [agentReadiness("opencode", "OpenCode")] } };
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "" } };
			if (path === "/api/v1/orchestrators/delegate") return { error: { code: "SPAWN_TIMEOUT", message: "response lost" } };
			return { data: {} };
		});
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Fix it" } });
		fireEvent.click(startTask());
		await screen.findByText("response lost");
		fireEvent.click(startTask());
		await waitFor(() => expect(h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate")).toHaveLength(2));
		const requests = h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate");
		const firstID = requests[0][1].body.clientRequestId;
		expect(firstID).toBeTruthy();
		expect(requests[1][1].body.clientRequestId).toBe(firstID);
		await screen.findByText("response lost");
		fireEvent.change(task(), { target: { value: "Fix something else" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate")).toHaveLength(3));
		const changed = h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate")[2][1].body.clientRequestId;
		expect(changed).not.toBe(firstID);
	});

	it("preselects the highest-ranked ready agent for a standalone task", async () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("cursor", "Cursor", { authentication: "unauthorized" }),
			],
		};

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		await waitFor(() => expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument());
	});

	it("preserves an explicitly selected standalone agent when readiness rankings refresh", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		h.agentCatalog = {
			agents: [
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("claude-code", "Claude Code"),
			],
		};

		const { rerender } = render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(screen.getByLabelText("Agent"));
		expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code");

		h.agentCatalog = {
			agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex", { usageCount: 10, lastUsedAt: "2026-09-21T12:00:00Z" }),
			],
		};
		rerender(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() =>
			expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"),
		);
	});

	it("restores a standalone agent's draft model after switching away and back", async () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("claude-code", "Claude Code"),
			],
		};
		h.get.mockImplementation(async (path: string, request?: { params?: { path?: { agent?: string } } }) => {
			if (path.includes("/models")) {
				return request?.params?.path?.agent === "claude-code"
					? {
							data: {
								agent: "claude-code",
								selectionMode: "text",
								models: [{ id: "fable-5.1", label: "Fable 5.1", isDefault: true }],
								allowCustom: true,
							},
						}
					: {
							data: {
								agent: "codex",
								selectionMode: "text",
								models: [
									{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
									{ id: "gpt-5.5", label: "GPT-5.5" },
								],
								allowCustom: true,
							},
						};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		expect(model).toHaveTextContent("GPT-5.5");

		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Fable 5.1"));
		fireEvent.click(screen.getByLabelText("Agent"));

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
	});

	it("restores the last successfully spawned standalone harness and model in a new composer", async () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("claude-code", "Claude Code"),
			],
		};
		h.get.mockImplementation(async (path: string, request?: { params?: { path?: { agent?: string } } }) => {
			if (path.includes("/models")) {
				return request?.params?.path?.agent === "claude-code"
					? {
							data: {
								agent: "claude-code",
								selectionMode: "text",
								models: [{ id: "fable-5.1", label: "Fable 5.1", isDefault: true }],
								allowCustom: true,
							},
						}
					: {
							data: {
								agent: "codex",
								selectionMode: "text",
								models: [
									{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
									{ id: "gpt-5.5", label: "GPT-5.5" },
								],
								allowCustom: true,
							},
						};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-remembered" } } });

		const first = render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		fireEvent.click(await screen.findByLabelText("Agent"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Fable 5.1");
		fireEvent.change(task(), { target: { value: "Remember this setup" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		first.unmount();

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Fable 5.1");
	});

	it("persists successful model choices per project without leaking them to another project", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [
							{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
							{ id: "gpt-5.5", label: "GPT-5.5" },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "project-remembered" } });

		const first = render(<Wrap><TaskComposer projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		fireEvent.change(task(), { target: { value: "Remember this project setup" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		first.unmount();

		const remembered = render(<Wrap><TaskComposer projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
		remembered.unmount();

		render(<Wrap><TaskComposer projectId="project-b" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-6-Astra"));
	});

	it("does not persist a standalone preference when task creation fails", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [
							{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
							{ id: "gpt-5.5", label: "GPT-5.5" },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ error: { code: "SPAWN_FAILED", message: "Could not start task" } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		fireEvent.change(task(), { target: { value: "This spawn will fail" } });
		fireEvent.click(screen.getByText("Start task"));

		expect(await screen.findByText("Could not start task")).toBeInTheDocument();
		expect(window.localStorage.getItem("ao.taskComposer.preferences.v1")).toBeNull();
	});

	it("falls back when remembered standalone harness and model choices are no longer valid", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			__standalone__: {
				lastAgent: "removed-agent",
				agents: {
					codex: { model: "retired-model", mode: "" },
					"removed-agent": { model: "removed-model", mode: "" },
				},
			},
		}));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }],
						allowCustom: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-6-Astra");
	});

	it("keeps a standalone task unselected when no agent is ready", () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("claude-code", "Claude Code", { installation: "not_installed" }),
				agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
			],
		};

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "");
		expect(screen.getByLabelText("Model")).toHaveTextContent("Select agent");
		expect(screen.getByLabelText("Model")).toHaveAttribute("aria-disabled", "true");
	});

	it("does not show another view's failed lookup of the standalone sentinel as a Scratchpad error", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// A Scratchpad chat elsewhere asked the daemon for the sentinel as a project.
		await queryClient.prefetchQuery({
			queryKey: ["project", "__standalone__"],
			queryFn: async () => { throw new Error("Project id failed storage-path validation"); },
		});
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };

		render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		expect(screen.queryByText("Project id failed storage-path validation")).not.toBeInTheDocument();
		await waitFor(() => expect(screen.getByText("Start task")).toBeEnabled());
	});

	it("starts a standalone worker without loading or sending a project", async () => {
		const onCreated = vi.fn();
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={onCreated} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.change(task(), { target: { value: "Research release options" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("standalone-1"));
		expect(h.post).toHaveBeenCalledWith(
			"/api/v1/sessions",
			expect.objectContaining({
				body: expect.objectContaining({
					kind: "worker",
					harness: "codex",
					prompt: "Research release options",
				}),
			}),
		);
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("projectId");
		expect(h.get.mock.calls.some(([path]) => path === "/api/v1/projects/{id}")).toBe(false);
	});

	it("sends the visible default model when starting a standalone worker", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-6-astra", label: "GPT-6 Astra", isDefault: true },
							{ id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
						],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-6 Astra"));
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ model: "gpt-6-astra" }) }),
			),
		);
	});

	it("sends the visible default mode when starting a standalone mode-list worker", async () => {
		h.agentCatalog = { agents: [agentReadiness("amp", "Amp")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "amp",
						selectionMode: "mode",
						models: [
							{ id: "high", label: "High", isDefault: true },
							{ id: "low", label: "Low" },
						],
						allowCustom: false,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("High"));
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ model: "high" }) }),
			),
		);
	});

	it("sends the visible default effort when starting a standalone worker", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{
							id: "gpt-5.6-sol",
							label: "GPT-5.6 Sol",
							isDefault: true,
							efforts: ["low", "high"],
							defaultEffort: "high",
						}],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		expect(await screen.findByRole("button", { name: "Effort" })).toHaveTextContent("High");
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({
					body: expect.objectContaining({ model: "gpt-5.6-sol", effort: "high" }),
				}),
			),
		);
	});

	it("sends the selected effort when starting a standalone worker", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, efforts: ["high"] }],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		fireEvent.click(screen.getByLabelText("Agent"));
		const effort = await screen.findByRole("button", { name: "Effort" });
		await userEvent.click(effort);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ effort: "high" }) }),
			),
		);
	});

	it("selects and sends a middle effort when the model reports levels but no default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, efforts: ["low", "medium", "high", "xhigh"] }],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		fireEvent.click(screen.getByLabelText("Agent"));
		const effort = await screen.findByRole("button", { name: "Effort" });
		expect(effort).toHaveTextContent(/^Medium$/);
		await userEvent.click(effort);
		expect(screen.getByRole("menuitemradio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
		await userEvent.keyboard("{Escape}");
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ effort: "medium" }) }),
			),
		);
	});

	it("does not run provider readiness before Start", async () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Task")).toBeInTheDocument());
		expect(h.ensureReadiness).not.toHaveBeenCalled();
	});

	it("submits a gateway-backed Claude project when refreshed global readiness is unauthorized", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "text", models: [], allowCustom: true } };
			}
			return {
				data: {
					status: "ok",
					project: {
						agent: "claude-code",
						config: { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } },
					},
				},
			};
		});
		const unauthorized = agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" });
		h.ensureTargetedReadiness.mockResolvedValueOnce({ agents: [unauthorized] });
		h.post.mockResolvedValueOnce({ data: { workerId: "worker-1" } });
		const onCreated = vi.fn();

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("worker-1"));
		expect(h.ensureTargetedReadiness).toHaveBeenCalledWith(["claude-code"], "launch", undefined);
	});

	it("keeps submission enabled for a gateway-backed Claude project when cached global readiness is unauthorized", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "text", models: [], allowCustom: true } };
			}
			return {
				data: {
					status: "ok",
					project: {
						agent: "claude-code",
						config: { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } },
					},
				},
			};
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		h.agentCatalog = {
			agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })],
		};
		h.ensureTargetedReadiness.mockResolvedValueOnce({
			agents: [agentReadiness("claude-code", "Claude Code", { authentication: "authorized" })],
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "worker-1" } });

		render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		const submit = screen.getByRole("button", { name: "Start task" });
		expect(submit).toBeEnabled();
		fireEvent.click(submit);

		await waitFor(() => expect(h.ensureTargetedReadiness).toHaveBeenCalledWith(["claude-code"], "launch", undefined));
		await waitFor(() => expect(h.post).toHaveBeenCalled());
	});

	it("waits for project context before allowing a local task to start", async () => {
		let resolveProject!: (value: unknown) => void;
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			}
			if (path === "/api/v1/projects/{id}") {
				return new Promise((resolve) => {
					resolveProject = resolve;
				});
			}
			return { data: undefined };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(startTask()).toBeDisabled();
		expect(screen.queryByTestId("execution-context")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "should wait" } });
		fireEvent.keyDown(task(), { key: "Enter", shiftKey: false, altKey: false });
		expect(h.post).not.toHaveBeenCalled();

		await act(async () =>
			resolveProject({ data: { status: "ok", project: { name: "my-app", repo: "acme/my-app", defaultBranch: "main", path: "/repo", config: {} } } }),
		);
		await waitForTaskReady();
	});

	it.each([
		["binary launch failure", "AGENT_BINARY_NOT_FOUND"],
		["project credential rejection", "AGENT_AUTH_REQUIRED"],
	] as const)("waits for and caches targeted readiness after a %s", async (_name, errorCode) => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		h.post.mockResolvedValueOnce({
			error: { code: errorCode, message: "Codex is not ready" },
		});
		const stale = agentReadiness("codex", "Codex", { freshness: "stale" });
		const completed = agentReadiness("codex", "Codex", { installation: "not_installed" });
		let finishReadiness!: (value: { agents: ReturnType<typeof agentReadiness>[] }) => void;
		h.ensureTargetedReadiness
			.mockResolvedValueOnce({ agents: [stale] })
			.mockReturnValueOnce(
			new Promise((resolve) => {
				finishReadiness = resolve;
			}),
			);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(agentReadinessQueryKey, { agents: [stale] });

		render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(h.ensureTargetedReadiness).toHaveBeenCalledTimes(2));
		expect(h.ensureTargetedReadiness).toHaveBeenLastCalledWith(["codex"], "launch", undefined);
		const expectedError = errorCode === "AGENT_BINARY_NOT_FOUND"
			? "This agent is not installed. Open Agent Harnesses settings to install it, then try again."
			: "Codex is not ready";
		expect(screen.queryByText(expectedError)).not.toBeInTheDocument();

		await act(async () => finishReadiness({ agents: [completed] }));
		expect(await screen.findByText(expectedError)).toBeInTheDocument();
		if (errorCode === "AGENT_BINARY_NOT_FOUND") {
			fireEvent.click(screen.getByRole("button", { name: "Open Agent Harnesses" }));
			expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({ section: "harness", focusAgentId: "codex" }));
		}
		expect(queryClient.getQueryData(agentReadinessQueryKey)).toEqual({ agents: [completed] });
	});

	it("starts a promptless worker when the task is empty", async () => {
		const onCreated = vi.fn();
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-empty" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);

		expect(task().getAttribute("placeholder")).toBeTruthy();
		expect(task()).toHaveClass("min-h-[calc(3lh+1.125rem)]");
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/orchestrators/delegate",
				expect.objectContaining({ body: expect.objectContaining({ projectId: "proj-1", brief: "" }) }),
			),
		);
		expect(onCreated).toHaveBeenCalledWith("sess-empty");
	});

	it("keeps prompt guidance in the field instead of adding a separate footer row", () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(task().getAttribute("placeholder")).toBeTruthy();
		expect(screen.queryByText("Start now — details can come later.")).not.toBeInTheDocument();
		expect(screen.queryByText("Shift+Enter for a new line")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Investigate the failure" } });
		expect(task()).toHaveValue("Investigate the failure");
	});

	it("does not rerender the agent control for every prompt keystroke", async () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toBeInTheDocument());
		h.agentValues.length = 0;

		fireEvent.change(task(), { target: { value: "a" } });
		fireEvent.change(task(), { target: { value: "ab" } });
		fireEvent.change(task(), { target: { value: "abc" } });

		expect(h.agentValues).toHaveLength(1);
	});

	it("uses 2:2:1 toolbar tracks when the selected model advertises effort", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: {
					agent: "codex",
					selectionMode: "catalog",
					models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"] }],
					allowCustom: true,
				} };
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await screen.findByRole("button", { name: "Effort" });
		const runControls = screen.getByRole("group", { name: "Runs with" });
		expect(runControls).toHaveClass("composer-run-controls", "composer-run-controls-with-effort");
		expect(runControls.closest(".composer-toolbar")).not.toBeNull();
		expect(runControls.querySelectorAll(".composer-toolbar-slot")).toHaveLength(3);
		expect(screen.getByTestId("agent-field").closest(".composer-toolbar-slot")).not.toBeNull();
		expect(screen.getByLabelText("Model").closest(".composer-toolbar-slot")).not.toBeNull();
		expect(screen.getByLabelText("Effort").closest(".composer-toolbar-effort-slot")).not.toBeNull();
	});

	it("keeps the file attach control in the bottom action row", () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(screen.getByRole("button", { name: "Add file" }).closest(".composer-toolbar")).not.toBeNull();
	});

	it("emits busy state around an in-flight create and reports the new session", async () => {
		const onSubmittingChange = vi.fn();
		const onCreated = vi.fn();
		let resolveCreate!: (value: { data: { workerId: string } }) => void;
		h.post.mockReturnValueOnce(new Promise((resolve) => (resolveCreate = resolve)));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} onSubmittingChange={onSubmittingChange} />
			</Wrap>,
		);

		fireEvent.change(task(), { target: { value: "Do the thing" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(onSubmittingChange).toHaveBeenLastCalledWith(true));
		expect(h.post).toHaveBeenCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({
				body: expect.not.objectContaining({ attachments: expect.anything() }),
			}),
		);
		expect(h.post).toHaveBeenCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({
				body: expect.objectContaining({ projectId: "proj-1", brief: "Do the thing" }),
			}),
		);

		await act(async () => resolveCreate({ data: { workerId: "sess-1" } }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-1"));
		await waitFor(() => expect(onSubmittingChange).toHaveBeenLastCalledWith(false));
	});

	it("locks agent and model selection while task creation is in flight, then unlocks them after failure", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		let rejectCreate!: (error: Error) => void;
		h.post.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectCreate = reject)));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const agent = await screen.findByTestId("agent-field");
		await waitFor(() => expect(agent).toHaveAttribute("data-value", "codex"));
		const model = await screen.findByRole("button", { name: "Model" });
		const prompt = task();
		expect(agent).toBeEnabled();
		expect(model).toBeEnabled();
		expect(prompt).toBeEnabled();

		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(agent).toBeDisabled();
		expect(model).toBeDisabled();
		expect(prompt).toBeDisabled();

		await act(async () => rejectCreate(new Error("creation failed")));
		await screen.findByText("creation failed");
		expect(agent).toBeEnabled();
		expect(model).toBeEnabled();
		expect(prompt).toBeEnabled();
	});

	it.each([
		{
			name: "mode",
			catalog: {
				agent: "codex",
				selectionMode: "mode",
				models: [{ id: "plan", label: "Plan", isDefault: true }],
				customModelEntry: "none",
				allowCustom: false,
			},
			controls: async () => [await screen.findByRole("button", { name: "Model" })],
		},
		{
			name: "catalog",
			catalog: {
				agent: "codex",
				selectionMode: "catalog",
				models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }],
				customModelEntry: "none",
				allowCustom: false,
			},
			controls: async () => [await screen.findByRole("button", { name: "Model" })],
		},
	])("locks the $name selector while creating and restores it after failure", async ({ catalog, controls }) => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: catalog };
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		let rejectCreate!: (error: Error) => void;
		h.post.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectCreate = reject)));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent(catalog.models[0].label));
		const modelControls = await controls();
		for (const control of modelControls) expect(control).toBeEnabled();

		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		for (const control of modelControls) expect(control).toBeDisabled();

		await act(async () => rejectCreate(new Error("creation failed")));
		await screen.findByText("creation failed");
		for (const control of modelControls) expect(control).toBeEnabled();
	});

	it("attaches a selected file and sends it in the delegate body", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });

		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
		fireEvent.change(input, { target: { files: [file] } });

		expect(await screen.findByText("notes.txt")).toBeInTheDocument();

		fireEvent.change(task(), { target: { value: "Use the notes" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		const body = h.post.mock.calls[0][1].body as {
			attachments?: Array<{ mimeType: string; data: string }>;
		};
		expect(h.post.mock.calls[0][1].headers).toEqual({ "X-AO-Attachment-Upload": "1" });
		expect(body.attachments).toHaveLength(1);
		expect(body.attachments?.[0].mimeType).toBe("text/plain");
		expect(body.attachments?.[0].data.length).toBeGreaterThan(0);
	});

	// An older control plane lists this device's models, whose first one the cloud VM may not run.
	it("waits for a selected file read before submitting", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });
		let finishRead!: () => void;
		class SlowFileReader {
			error: Error | null = null;
			result: string | ArrayBuffer | null = null;
			onerror: (() => void) | null = null;
			onload: (() => void) | null = null;

			readAsDataURL(file: File) {
				finishRead = () => {
					this.result = `data:${file.type};base64,AQID`;
					this.onload?.();
				};
			}
		}
		vi.stubGlobal("FileReader", SlowFileReader);

		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array([1, 2, 3])], "slow.txt", { type: "text/plain" })] },
		});
		fireEvent.change(task(), { target: { value: "Use the slow file" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		expect(h.post).not.toHaveBeenCalled();

		await act(async () => finishRead());
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({
			attachments: [{ mimeType: "text/plain", data: "AQID" }],
		});
	});

	it("waits for both rapidly selected file batches before delegating", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });
		const pendingReads: Array<() => void> = [];
		class SlowFileReader {
			error: Error | null = null;
			result: string | ArrayBuffer | null = null;
			onerror: (() => void) | null = null;
			onload: (() => void) | null = null;

			readAsDataURL(file: File) {
				pendingReads.push(() => {
					this.result = `data:${file.type};base64,${file.name === "first.txt" ? "AQ==" : "Ag=="}`;
					this.onload?.();
				});
			}
		}
		vi.stubGlobal("FileReader", SlowFileReader);
		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);
		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array([1])], "first.txt", { type: "text/plain" })] },
		});
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array([2])], "second.txt", { type: "text/plain" })] },
		});
		fireEvent.change(task(), { target: { value: "Use both files" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));
		expect(h.post).not.toHaveBeenCalled();

		await act(async () => pendingReads.shift()?.());
		await waitFor(() => expect(pendingReads).toHaveLength(1));
		expect(h.post).not.toHaveBeenCalled();
		await act(async () => pendingReads.shift()?.());

		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({
			attachments: [
				{ mimeType: "text/plain", data: "AQ==" },
				{ mimeType: "text/plain", data: "Ag==" },
			],
		});
	});

	it("removes a selected file before submitting", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });

		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
		fireEvent.change(input, { target: { files: [file] } });

		expect(await screen.findByText("notes.txt")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
		await waitFor(() => expect(screen.queryByText("notes.txt")).not.toBeInTheDocument());

		fireEvent.change(task(), { target: { value: "No attachment now" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].headers).toBeUndefined();
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("attachments");
	});

	it("clears busy state when a create rejects", async () => {
		const onSubmittingChange = vi.fn();
		h.post.mockRejectedValueOnce(new Error("nope"));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} onSubmittingChange={onSubmittingChange} />
			</Wrap>,
		);

		fireEvent.change(task(), { target: { value: "B" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(screen.getByText("nope")).toBeInTheDocument());
		await waitFor(() => expect(onSubmittingChange).toHaveBeenLastCalledWith(false));
	});

	it("silently routes agents without Chat support to Terminal UI", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "grok",
						selectionMode: "catalog",
						models: [{ id: "grok-4.6", label: "grok-4.6", isDefault: true }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "grok", config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-grok" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("grok-4.6");
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Do the thing" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({ body: expect.objectContaining({ agent: "grok", mode: "tui" }) }),
		));
	});

	it("preserves Codex effort when retrying in Terminal UI", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{
							id: "gpt-test",
							label: "GPT Test",
							isDefault: true,
							efforts: ["low", "high"],
						}],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		h.post
			.mockResolvedValueOnce({ error: { code: "CHAT_DRIVER_UNAVAILABLE" } })
			.mockResolvedValueOnce({ data: { workerId: "sess-tui" } });
		const onCreated = vi.fn();

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);
		await userEvent.click(await screen.findByRole("button", { name: "Effort" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
		fireEvent.change(task(), { target: { value: "Do the thing" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		const fallback = await screen.findByRole("button", { name: "Create as Terminal UI" });
		fireEvent.click(fallback);
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-tui"));
		expect(h.post).toHaveBeenLastCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({ body: expect.objectContaining({ effort: "high", mode: "tui" }) }),
		);
	});

	it("refreshes a stale model list and retries once when the effort cannot be checked", async () => {
		const catalog = { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, efforts: ["low", "high"] }], allowCustom: false };
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: catalog }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		const unavailable = { error: { code: "MODEL_CAPABILITIES_UNAVAILABLE", message: "spawn: model capabilities unavailable for model \"gpt-5\"" } };
		const delegate = vi.fn()
			.mockResolvedValueOnce(unavailable)
			.mockResolvedValueOnce({ data: { workerId: "sess-after-refresh" } });
		h.post.mockImplementation(async (path: string, request: unknown) => {
			if (path === "/api/v1/agents/{agent}/models/refresh") return { data: catalog };
			if (path === "/api/v1/orchestrators/delegate") return delegate(path, request);
			return { data: {} };
		});
		const onCreated = vi.fn();

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Retry past a stale catalog" } });
		fireEvent.click(startTask());

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-after-refresh"));
		expect(h.post).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/refresh", expect.anything());
		expect(delegate).toHaveBeenCalledTimes(2);
		// One request id for both tries, so a lost first response cannot create a second session.
		expect(delegate.mock.calls[1][1].body.clientRequestId).toBe(delegate.mock.calls[0][1].body.clientRequestId);
	});

	it("offers an explicit approval-less retry from structured capability details", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "cursor", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { agent: "cursor", config: {} } } };
		});
		h.post
			.mockResolvedValueOnce({
				error: {
					code: "SESSION_MODE_UNSUPPORTED",
					message: "This provider cannot satisfy the selected approval policy",
					details: {
						missingCapabilities: ["approvals"],
						allowedApprovalModes: ["bypass-permissions"],
					},
				},
			})
			.mockResolvedValueOnce({ data: { workerId: "sess-pi" } });
		const onCreated = vi.fn();

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "cursor"));
		fireEvent.change(task(), { target: { value: "Use approval-less Chat" } });
		fireEvent.click(screen.getByText("Start task"));

		const fallback = await screen.findByRole("button", { name: "Start without approvals" });
		fireEvent.click(fallback);
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-pi"));
		expect(h.post).toHaveBeenLastCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({
				body: expect.objectContaining({ approvalMode: "bypass-permissions" }),
			}),
		);
		expect(h.post.mock.calls[1][1].body).not.toHaveProperty("mode");
	});

	it("starts a standalone Unreal task in Chat after approval-less retry", async () => {
		h.agentCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "tui", chatHarnesses: ["unreal-agent"] } };
			}
			if (path.includes("/models")) {
				return { data: { agent: "unreal-agent", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post
			.mockResolvedValueOnce({
				error: {
					code: "SESSION_MODE_UNSUPPORTED",
					message: "This provider cannot satisfy the selected approval policy",
					details: { missingCapabilities: ["approvals"], allowedApprovalModes: ["bypass-permissions"] },
				},
			})
			.mockResolvedValueOnce({ data: { session: { id: "sess-unreal" } } });
		const onCreated = vi.fn();

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "unreal-agent"));
		fireEvent.change(task(), { target: { value: "Say hello" } });
		fireEvent.click(startTask());
		fireEvent.click(await screen.findByRole("button", { name: "Start without approvals" }));

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-unreal"));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ harness: "unreal-agent", mode: "chat" });
		expect(h.post.mock.calls[1][1].body).toMatchObject({
			harness: "unreal-agent", mode: "chat", approvalMode: "bypass-permissions",
		});
	});

	it("reports a standalone create failure", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.post.mockResolvedValue({ error: { code: "SESSION_CREATE_FAILED", message: "no session" } });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.change(task(), { target: { value: "Say hello" } });
		fireEvent.click(screen.getByText("Start task"));
		expect(await screen.findByRole("alert")).toHaveTextContent("no session");
		expect(h.capture).toHaveBeenCalledWith("ao.tasks.create_failed", { scope: "standalone" });
	});

	it("reports dirty then clears it on unmount", () => {
		const onDirtyChange = vi.fn();
		const { unmount } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} onDirtyChange={onDirtyChange} />
			</Wrap>,
		);
		fireEvent.change(task(), { target: { value: "T" } });
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);
		unmount();
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);
	});

	it("preselects the project worker agent and spawns with it", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			}
			return {
				data: { status: "ok", project: { agent: "claude-code", config: { worker: { agent: "codex" } } } },
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-3" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));

		fireEvent.change(task(), { target: { value: "Ship it" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/orchestrators/delegate",
				expect.objectContaining({ body: expect.objectContaining({ agent: "codex" }) }),
			),
		);
	});

	it("renders a known default agent without an empty intermediate selection", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["project", "proj-1"], { agent: "codex", config: {} });

		render(
			<QueryClientProvider client={queryClient}>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</QueryClientProvider>,
		);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.6 Sol"));
		expect(h.agentValues).not.toContain("");
	});

	it("falls back to the global default agent when the project sets no worker agent", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { agent: "claude-code", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
	});

	it("exposes effort for any harness whose selected model advertises it", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "claude-code",
						selectionMode: "catalog",
						models: [{ id: "sonnet", label: "Sonnet", isDefault: true, efforts: ["low", "high"] }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "claude-code", config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "claude-worker" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Sonnet");
		expect(await screen.findByRole("button", { name: "Effort" })).toBeInTheDocument();
	});

	it("omits the repeated Claude prefix from Claude Code model labels", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "claude-code",
						selectionMode: "catalog",
						models: [
							{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", isDefault: true },
							{ id: "claude-opus-4-7", label: "Claude Opus 4.7" },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "claude-code", config: {} } } };
		});

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("Sonnet 4.5");
		expect(picker).not.toHaveTextContent("Claude");

		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Sonnet 4.5" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Opus 4.7" })).toBeInTheDocument();
		// The model menu; the agent's own name appears elsewhere in the composer.
		expect(within(screen.getByRole("menu")).queryByText(/^Claude /)).not.toBeInTheDocument();
	});

	it("preselects the agent's default model when the project configures none", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [
							{ id: "gpt-5", label: "GPT-5" },
							{ id: "gpt-5-codex", label: "GPT-5 Codex", isDefault: true },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-5 Codex");
	});

	it.each([
		{ name: "the newest Opus when nothing was run", agent: "claude-code", lastUsed: {}, expected: "Opus 5.5" },
		{ name: "the most recently run model, ahead of Opus", agent: "claude-code", lastUsed: { "claude-fable-5-1": "2026-10-01T12:00:00Z", "claude-sonnet-5-5": "2026-10-05T12:00:00Z" }, expected: "Sonnet 5.5" },
		{ name: "the project model, ahead of the last run", agent: "claude-code", lastUsed: { "claude-sonnet-5-5": "2026-10-05T12:00:00Z" }, projectModel: "claude-opus-4-8", expected: "Opus 4.8" },
		{ name: "the first listed model for another agent", agent: "codex", lastUsed: {}, expected: "Claude Fable 5.1" },
	])("opens $agent on $name", async ({ agent, lastUsed, projectModel, expected }) => {
		const models = ["fable-5-1", "opus-4-8", "opus-5-5", "sonnet-5-5"].map((slug) => ({
			id: `claude-${slug}`,
			label: `Claude ${slug.replace(/^(\w)/, (c) => c.toUpperCase()).replace(/-(\d)-(\d)/, " $1.$2")}`,
			lastUsedAt: (lastUsed as Record<string, string>)[`claude-${slug}`],
		}));
		h.get.mockImplementation(async (path: string) =>
			path.includes("/models")
				? { data: { agent, selectionMode: "text", models, allowCustom: false } }
				: { data: { status: "ok", project: { agent, config: { worker: { agent, agentConfig: projectModel ? { model: projectModel } : {} } } } } },
		);

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent(expected);
	});

	it("shows the saved frontend models immediately and updates the picker from the DB without a loader", async () => {
		const cached = {
			agentId: "codex", selectionMode: "catalog" as const, customModelEntry: "none" as const,
			models: [{ id: "cached-model", label: "GPT Cached", isDefault: true }],
			allowCustom: false, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z",
		};
		cacheAgentModels(cached, "codex", "");
		const updated = { ...cached, models: [{ id: "fresh-model", label: "GPT Fresh", isDefault: true }] };
		let finishDB!: (value: { data: typeof cached }) => void;
		const dbResponse = new Promise<{ data: typeof cached }>((resolve) => { finishDB = resolve; });
		h.get.mockImplementation(async (path: string, options?: { params?: { query?: { catalogOnly?: boolean } } }) => {
			if (path.includes("/models")) return options?.params?.query?.catalogOnly ? dbResponse : { data: updated };
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["project", "proj-1"], { agent: "codex", config: {} });
		const view = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		try {
			expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT Cached");
			expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument();
			await act(async () => finishDB({ data: updated }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT Fresh"));
			expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument();
		} finally {
			finishDB({ data: updated });
			view.unmount();
			queryClient.clear();
		}
	});

	it("keeps the picker visible without a loader while a new agent's DB catalog resolves", async () => {
		let resolveClaudeCatalog!: (value: {
			data: {
				agent: string;
				selectionMode: "text";
				models: Array<{ id: string; label: string; isDefault: boolean }>;
				allowCustom: boolean;
			};
		}) => void;
		h.get.mockImplementation(async (path: string, request?: { params?: { path?: { agent?: string } } }) => {
			if (path.includes("/models")) {
				if (request?.params?.path?.agent === "claude-code") {
					return new Promise((resolve) => {
						resolveClaudeCatalog = resolve;
					});
				}
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.6 Sol");
		fireEvent.click(screen.getByTestId("agent-field"));

		expect(screen.getByLabelText("Model")).not.toHaveTextContent("GPT-5.6 Sol");
		expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Select model");

		await act(async () => {
			resolveClaudeCatalog({
				data: {
					agent: "claude-code",
					selectionMode: "text",
					models: [{ id: "opus[1m]", label: "opus[1m]", isDefault: true }],
					allowCustom: true,
				},
			});
		});
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("opus[1m]");
	});

	it("selects the first listed model when the provider reports no default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{ id: "gpt-5", label: "GPT-5" }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("GPT-5");

		h.post.mockResolvedValueOnce({ data: { workerId: "sess-unreported-model" } });
		fireEvent.change(task(), { target: { value: "Use the first model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalled());
		expect(h.post.mock.calls[0][1].body).toHaveProperty("model", "gpt-5");
	});

	it("shows Memcode's native model list and sends an explicit choice", async () => {
		h.agentCatalog = { agents: [agentReadiness("memcode", "memcode", { authentication: "configured" })] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agentId: "memcode", selectionMode: "catalog", models: [{ id: "sonnet", label: "Sonnet 5" }, { id: "opus", label: "Opus 5.5" }], customModelEntry: "none", allowCustom: false } };
			return { data: { status: "ok", project: { agent: "memcode", config: { worker: { agent: "memcode" } } } } };
		});

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Sonnet 5" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Opus 5.5" }));
		expect(picker).toHaveTextContent("Opus 5.5");
		h.post.mockResolvedValueOnce({ data: { workerId: "memcode-task" } });
		fireEvent.change(task(), { target: { value: "Use the native model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalled());
		expect(h.post.mock.calls[0][1].body).toHaveProperty("model", "opus");
	});

	it("inherits the project worker model without saving it as a task override", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-5", label: "GPT-5" },
							{ id: "gpt-5-codex", label: "GPT-5 Codex", isDefault: true },
						],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						agent: "codex",
						config: { worker: { agent: "codex", agentConfig: { model: "gpt-5" } } },
					},
				},
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-default-model" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-5");
		fireEvent.change(task(), { target: { value: "Use project default model" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toEqual(expect.objectContaining({ agent: "codex" }));
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("model");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex.model).toBe("");
	});

	it("forwards model refresh metadata to the task picker", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }],
						allowCustom: true,
						refreshState: "error",
						refreshError: "Provider temporarily unavailable",
						retryAt: "2026-09-23T08:05:00Z",
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		expect(await screen.findByTitle("Provider temporarily unavailable")).toBeInTheDocument();
	});

	it("does not render free text when models must be configured in the agent", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agentId: "opencode",
						selectionMode: "catalog",
						models: [],
						customModelEntry: "configured",
						allowCustom: false,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "opencode", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const picker = await screen.findByRole("button", { name: "Model" });
		expect(screen.queryByRole("textbox", { name: "Model" })).not.toBeInTheDocument();
		await waitFor(() => expect(localModelReads().length).toBeGreaterThan(0));
		await userEvent.click(picker);
		expect(await screen.findByText("Configure the model in OpenCode, then refresh.")).toBeInTheDocument();
	});

	it("uses the project worker model as the new task model default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-5", label: "GPT-5" },
							{ id: "gpt-5.1", label: "GPT-5.1" },
						],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						config: { worker: { agent: "codex", agentConfig: { model: "gpt-5" } } },
					},
				},
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-2" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const model = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(model);
		expect(screen.queryByRole("menuitem", { name: "Use agent model" })).not.toBeInTheDocument();
		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT-5.1" }));
		fireEvent.change(task(), { target: { value: "Use the selected model" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/orchestrators/delegate",
				expect.objectContaining({
					body: expect.objectContaining({ model: "gpt-5.1" }),
				}),
			),
		);
	});

	function mockDisabledModels(disabledModels: string[]) {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "tui", chatHarnesses: [], harnessDefaults: { codex: { disabledModels } } } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-default", label: "GPT Default", isDefault: true },
							{ id: "gpt-other", label: "GPT Other" },
						],
						allowCustom: false,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } };
		});
	}

	it("opens on an offered model when Settings hides the catalog default", async () => {
		mockDisabledModels(["gpt-default"]);
		h.post.mockResolvedValue({ data: { workerId: "sess-offered" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT Other"));
		await userEvent.click(model);
		expect(screen.queryByRole("menuitem", { name: "GPT Default" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Use an offered model" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ model: "gpt-other" });
	});

	it("keeps the composer usable when the catalog response has no model list", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { status: "ok" } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.get).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", expect.anything()));
		expect(task()).toBeVisible();
		fireEvent.change(task(), { target: { value: "Use the native model" } });
		expect(task()).toHaveValue("Use the native model");
	});

	// A model is always selected: with no reported default, FX starts on its first offered model.
	it.each([false, true])("selects FX's first offered model when no default is reported (unrelated model hidden: %s)", async (hideUnrelated) => {
		h.agentCatalog = { agents: [agentReadiness("fx", "FX")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "tui", chatHarnesses: [], harnessDefaults: { fx: {
					disabledModels: hideUnrelated ? ["fx:gateway:beta"] : [],
				} } } };
			}
			if (path.includes("/models")) {
				return { data: { agent: "fx", selectionMode: "catalog", allowCustom: true, refreshRecommended: false, models: [
					{ id: "fx:codex:alpha", label: "Codex Alpha", provider: "codex" },
					{ id: "fx:gateway:beta", label: "Gateway Beta", provider: "gateway" },
					{ id: "fx:gateway:zeta", label: "Gateway Zeta", provider: "gateway" },
				] } };
			}
			return { data: { status: "ok", project: { config: { worker: { agent: "fx" } } } } };
		});
		h.post.mockResolvedValue({ data: { workerId: "sess-fx-native" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "fx"));
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Gateway Zeta" })).toBeInTheDocument();
		if (hideUnrelated) {
			expect(screen.queryByRole("menuitem", { name: "Gateway Beta" })).not.toBeInTheDocument();
		} else {
			expect(screen.getByRole("menuitem", { name: "Gateway Beta" })).toBeInTheDocument();
		}
		await userEvent.keyboard("{Escape}");
		expect(picker).toHaveTextContent("Codex Alpha");
		fireEvent.change(task(), { target: { value: "Start FX on its first model" } });
		await waitForTaskReady();
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ agent: "fx", model: "fx:codex:alpha" });
	});

	it("keeps the catalog default when Settings switches off no model", async () => {
		mockDisabledModels([]);
		h.post.mockResolvedValue({ data: { workerId: "sess-all" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT Default"));
		fireEvent.change(task(), { target: { value: "Use the default model" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ model: "gpt-default" });
	});

	it("inherits worker effort visually but sends only explicit task overrides", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{
							id: "gpt-test",
							label: "GPT Test",
							isDefault: true,
							efforts: ["default", "low", "high"],
							defaultEffort: "low",
						}],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: {
					model: "gpt-test", effort: "high",
				} } } } },
			};
		});
		h.post.mockResolvedValue({ data: { workerId: "sess-tuned" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("GPT Test");
		const effortPicker = await screen.findByRole("button", { name: "Effort" });
		expect(effortPicker).toHaveTextContent("High");

		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("effort");

		await userEvent.click(effortPicker);
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "Low" }));
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
		expect(h.post.mock.calls[1][1].body).toEqual(expect.objectContaining({ effort: "low" }));

		await userEvent.click(effortPicker);
		expect(screen.queryByRole("menuitem", { name: "Default" })).not.toBeInTheDocument();
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(3));
		expect(h.post.mock.calls[2][1].body).not.toHaveProperty("effort");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex).not.toHaveProperty("effort");
	});

	it("returns to the reported agent effort without pinning it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" },
			], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-tuned" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(picker).toHaveTextContent("Low"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("effort");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex).not.toHaveProperty("effort");
	});

	it("offers only concrete effort choices when the agent reports no preferred level", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"] },
			], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-tuned" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Effort" });
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		await userEvent.click(picker);
		expect(screen.queryByRole("menuitem", { name: "Use agent effort" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toEqual(expect.objectContaining({ effort: "high" }));
	});

	it("shows a stored implicit model as the catalog choice without pinning it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test", isDefault: true }], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: { model: "default" } } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT Test");
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("model");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex.model).toBe("");
	});

	it.each([
		{ selectionMode: "catalog", preferred: "GPT New", alternative: "GPT Old", preferenceField: "model", expectedModel: "preferred" },
		{ selectionMode: "mode", preferred: "Plan", alternative: "Fast", preferenceField: "mode", expectedModel: undefined },
	] as const)("returns $selectionMode to the provider's choice after a custom selection", async ({ selectionMode, preferred, alternative, preferenceField, expectedModel }) => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode, models: [
				{ id: "preferred", label: preferred, isDefault: true },
				{ id: "alternative", label: alternative },
			], allowCustom: selectionMode === "catalog" } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent(preferred));
		const picker = screen.getByRole("button", { name: "Model" });
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: alternative }));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body.model).toBe("alternative");

		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: preferred }));
		expect(picker).toHaveTextContent(preferred);
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
		expect(h.post.mock.calls[1][1].body.model).toBe(expectedModel);
		const saved = JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex;
		expect(saved[preferenceField]).toBe(expectedModel ?? "");
	});

	it("overrides an explicitly configured project model when choosing the provider's model", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-new", label: "GPT New", isDefault: true },
				{ id: "gpt-old", label: "GPT Old" },
			], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: { worker: { agent: "codex", agentConfig: { model: "gpt-old" } } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("GPT Old");
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT New" }));
		expect(picker).toHaveTextContent("GPT New");
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body.model).toBe("gpt-new");
	});

	it("selects the first mode when the agent reports no preferred mode", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "mode", models: [{ id: "fast", label: "Fast" }, { id: "deep", label: "Deep" }], allowCustom: false } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		// The mode picker replaces the model picker once the catalog says it lists modes.
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Fast"));
		fireEvent.change(task(), { target: { value: "Use the first mode" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toHaveProperty("model", "fast");
	});

	describe("model login errors", () => {
		const expiredDetail = "claude-code model discovery: claude-code: model discovery: Anthropic rejected the credential: OAuth access token has expired. Re-authenticate to continue.";
		function claudeCatalog(extra: Record<string, unknown>) {
			return {
				agent: "claude-code",
				selectionMode: "catalog",
				models: [
					{ id: "sonnet", label: "Sonnet 5.5" },
					{ id: "opus", label: "Opus 5.5" },
				],
				allowCustom: true,
				stale: true,
				...extra,
			};
		}
		function serveClaude(catalog: () => Record<string, unknown>) {
			h.get.mockImplementation(async (path: string) => path.includes("/models")
				? { data: catalog() }
				: { data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		}

		afterEach(() => {
			useUiStore.setState({ settingsModal: null });
		});

		it("replaces the raw provider error with a login shortcut and an inline retry", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
			serveClaude(() => claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }));
			h.post.mockImplementation(async (path: string) => path === "/api/v1/agents/{agent}/models/refresh"
				? { data: claudeCatalog({ stale: false }) }
				: { data: {} });

			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

			const notice = await screen.findByTestId("model-catalog-notice");
			expect(notice).toHaveTextContent("Claude Code isn't logged in on this computer, so its models couldn't load.");
			expect(screen.queryByText(expiredDetail)).not.toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Details" }));
			expect(screen.getByText(expiredDetail)).toBeInTheDocument();

			await userEvent.click(screen.getByRole("button", { name: "Log in" }));
			expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({
				scope: "global", section: "harness", focusAgentId: "claude-code", startLogin: true,
			}));

			await userEvent.click(screen.getByRole("button", { name: "Retry" }));
			await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/refresh", expect.objectContaining({
				params: expect.objectContaining({ path: { agent: "claude-code" } }),
			})));
			await waitFor(() => expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument());
		});

		it("stays quiet about an expired login that Claude Code renews on its own", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "configured" })] };
			serveClaude(() => claudeCatalog({ warning: "the saved Claude Code login token expired", warningCode: "auth_expired" }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await waitFor(() => expect(h.get).toHaveBeenCalledWith(expect.stringContaining("/models"), expect.anything()));
			// The catalog has rendered once its models are listed; only then is
			// the absence of the notice meaningful.
			await userEvent.click(await screen.findByRole("button", { name: "Model" }));
			expect(await screen.findByText("Sonnet 5.5")).toBeInTheDocument();
			expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument();
			expect(screen.queryByText("the saved Claude Code login token expired")).not.toBeInTheDocument();
		});

		// A remote host may run an older daemon that still refuses the spawn for a
		// stale catalog, so it keeps the notice and its Log in shortcut.
		it("keeps the expired-login notice for a remote host", async () => {
			const claude = agentReadiness("claude-code", "Claude Code", { authentication: "configured" });
			h.agentCatalog = { agents: [claude] };
			h.remoteGet.mockImplementation(async (path: string) => {
				if (path.includes("/models")) return { data: claudeCatalog({ warning: "the saved Claude Code login token expired", warningCode: "auth_expired" }) };
				if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: [] } };
				return { data: { status: "ok", project: { id: "project-a", config: { worker: { agent: "claude-code" } } } } };
			});
			h.remotePost.mockImplementation(async (path: string) => path === "/api/v1/agents/readiness/ensure"
				? { data: { agents: [claude] } }
				: { data: {} });
			render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
			const notice = await screen.findByTestId("model-catalog-notice");
			// The host's login only expired, so say that rather than "not logged in
			// on this computer".
			expect(notice).toHaveTextContent("Claude Code's saved login has expired.");
			expect(notice).not.toHaveTextContent("isn't logged in on this computer");
			expect(screen.getByRole("button", { name: "Log in again" })).toBeInTheDocument();
		});

		it("recognizes a login error from a daemon that predates warning codes", async () => {
			serveClaude(() => claudeCatalog({ warning: expiredDetail }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			expect(await screen.findByTestId("model-catalog-notice")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
		});

		it("keeps other model warnings as plain text", async () => {
			serveClaude(() => claudeCatalog({ warning: "provider temporarily unavailable" }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			expect(await screen.findByText("provider temporarily unavailable")).toBeInTheDocument();
			expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument();
		});

		// A cloud task runs with the cloud credential and the control plane's
		// catalog, so this computer's login never reads as a problem.
		it("re-reads the catalog by itself once the agent reads as logged in", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
			let loggedIn = false;
			serveClaude(() => loggedIn ? claudeCatalog({ stale: false }) : claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }));
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await screen.findByTestId("model-catalog-notice");

			loggedIn = true;
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "authorized" })] };
			view.rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await waitFor(() => expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument());
		});

		it("re-reads the catalog when the window regains focus while a login error shows", async () => {
			let loggedIn = false;
			serveClaude(() => loggedIn ? claudeCatalog({ stale: false }) : claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await screen.findByTestId("model-catalog-notice");
			loggedIn = true;
			act(() => { window.dispatchEvent(new Event("focus")); });
			await waitFor(() => expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument());
		});
	});
});

describe("TaskComposer local saved choices", () => {
	const PREFERENCES = "ao.taskComposer.preferences.v1";
	const savedCodex = () => JSON.parse(window.localStorage.getItem(PREFERENCES) ?? "{}")["proj-1"]?.agents?.codex;

	/** A local Codex project, with the worker effort `projectEffort` names, and one model list for every agent. */
	function localProject(projectEffort?: string) {
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => path.includes("/models")
			? { data: { agent: init?.params?.path?.agent ?? "codex", selectionMode: "catalog", allowCustom: true, refreshRecommended: false, models: [
				{ id: "gpt-a", label: "GPT A", isDefault: true, efforts: ["low", "high"] },
				{ id: "gpt-b", label: "GPT B", efforts: ["low", "high"] },
			] } }
			: { data: { status: "ok", project: { agent: "codex", config: { worker: { agent: "codex", ...(projectEffort ? { agentConfig: { effort: projectEffort } } : {}) } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });
	}

	it("keeps an effort saved before this release over the project's worker effort", async () => {
		window.localStorage.setItem(PREFERENCES, JSON.stringify({
			"proj-1": { lastAgent: "codex", agents: { codex: { model: "", mode: "", effort: "low" } } },
		}));
		localProject("high");
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const effort = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(effort).toHaveTextContent("Low"));
		fireEvent.change(task(), { target: { value: "Keep my effort" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything()));
		expect(delegated()[0]).toEqual(expect.objectContaining({ effort: "low" }));
		expect(savedCodex()).toEqual({ model: "", mode: "", effort: "low" });
	});

	it("saves on launch what it always did, the effort shown included", async () => {
		localProject();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT A"));
		fireEvent.change(task(), { target: { value: "Untouched" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(savedCodex()).toEqual({ model: "", mode: "", effort: "low" });
	});

	it("keeps the model shown for an agent switched away from and back to, as it always did", async () => {
		localProject();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT A"));
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"));
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.change(task(), { target: { value: "Back on Codex" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		// The model the switch saved is remembered as a pick, so the launch keeps it.
		expect(savedCodex()).toEqual(expect.objectContaining({ model: "gpt-a" }));
	});
});

describe("useTaskLaunch agent choices", () => {
	function Choices() {
		const task = useTaskLaunch({ projectId: "proj-1" });
		return <ul>{task.agentChoices.map((agent) => <li key={agent.id}>{agent.id}</li>)}</ul>;
	}

	it("offers locally only agents that can start, never an \"Auth unknown\" one", async () => {
		h.get.mockResolvedValue({ data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("amp", "Amp", { authentication: "unknown" }),
			agentReadiness("fx", "fx", { authentication: "configured" }),
			agentReadiness("goose", "Goose", { authentication: "unauthorized" }),
			agentReadiness("crush", "Crush", { installation: "unknown" }),
			agentReadiness("aider", "Aider", { installation: "not_installed" }),
		] };
		render(<Wrap><Choices /></Wrap>);
		await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent).sort()).toEqual(["claude-code", "fx"]));
	});
});

describe("useTaskLaunch on the new chat page", () => {
	function LoadError() {
		const task = useTaskLaunch({ projectId: "__standalone__" });
		return <p>{task.remoteLoadError ?? "ready"}</p>;
	}

	it.each(["UNSUPPORTED_MODEL", "AGENT_BINARY_NOT_FOUND", "BRANCH_CHECKED_OUT_ELSEWHERE", "AGENT_AUTH_REQUIRED"])(
		"preserves the typed %s refusal for New Chat delivery handling",
		async (code) => {
			const details = { source: "daemon" };
			h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
				? { error: { code, message: "Daemon refused", details } }
				: { data: {} });
			let launch!: ReturnType<typeof useTaskLaunch>;
			function Launcher() {
				launch = useTaskLaunch({ projectId: "proj-1" });
				return null;
			}
			render(<Wrap><Launcher /></Wrap>);
			await waitFor(() => expect(launch.canSubmit).toBe(true));
			let refusal: unknown;
			await act(async () => { refusal = await launch.launch("Fix the build").catch((error: unknown) => error); });
			expect(refusal).toMatchObject({ name: "TaskCreateError", code, details });
			expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything());
		},
	);

	it("says at once that Scratchpad has no ready agent", async () => {
		h.agentCatalog = { agents: [agentReadiness("goose", "Goose", { authentication: "unauthorized" })] };
		render(<Wrap><LoadError /></Wrap>);
		await screen.findByText("No agent is ready. Set one up in Settings.");
	});

	it("reports no load error for Scratchpad once an agent is ready", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		render(<Wrap><LoadError /></Wrap>);
		await screen.findByText("ready");
	});

	it("keeps the prepared worktree a send in flight will claim when the page goes away", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } });
		h.delete.mockResolvedValue({});
		let created!: (value: unknown) => void;
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "proj-1-7" } };
			if (path === "/api/v1/orchestrators/delegate") return new Promise((done) => { created = done; });
			return { data: {} };
		});
		// The readiness check before the create is the window in which the page can go away.
		let checked!: () => void;
		h.ensureTargetedReadiness.mockReturnValue(new Promise((done) => { checked = () => done({ agents: [] }); }));
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		const { unmount } = render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		let launched!: Promise<string>;
		act(() => { launched = task.launch("Fix it"); });
		unmount();
		expect(h.delete).not.toHaveBeenCalled();

		await act(async () => { checked(); });
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ taskPreparation: "proj-1-7" }),
		})));
		await act(async () => {
			created({ data: { workerId: "proj-1-7" } });
			await launched;
		});
		// Answered, the send releases it as any send does.
		expect(h.delete).toHaveBeenCalledWith("/api/v1/task-preparations/{token}", { params: { path: { token: "proj-1-7" } } });
	});
});

describe("Chat launch permission capability boundary", () => {
	it.each(["proj-1", "__standalone__"])("preserves Unreal's omitted harness policy for direct and replay launches in %s", async (projectId) => {
		h.realPermissionDiscovery = true;
		h.agentCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["unreal-agent"], agent: "unreal-agent" } };
			if (path === "/api/v1/agents/chat/permission-modes") return { data: { agents: [{ agent: "unreal-agent", modes: ["bypass-permissions"] }] } };
			if (path.includes("/models")) return { data: { models: [], allowCustom: true, selectionMode: "text" } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "unreal-agent" } } } } };
		});
		h.post.mockResolvedValue({ data: { session: { id: "standalone-1" }, workerId: "proj-1-1" } });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		await waitFor(() => expect(task.approvalModes).toEqual(["bypass-permissions"]));
		const replay = task.launchSnapshot();
		expect(replay.approvalMode).toBeUndefined();
		const path = projectId === "__standalone__" ? "/api/v1/sessions" : "/api/v1/orchestrators/delegate";
		await act(async () => { await task.launch("use harness default"); });
		await act(async () => { await task.launch("replay harness default", { replay }); });
		const launches = h.post.mock.calls.filter(([route]) => route === path);
		expect(launches).toHaveLength(2);
		for (const [, options] of launches) expect(options.body).not.toHaveProperty("approvalMode");
		act(() => task.chooseTurnSettings({ ...task.turnSettings, approvalMode: "bypass-permissions" }));
		expect(task.launchSnapshot().approvalMode).toBe("bypass-permissions");
		await act(async () => { await task.launch("explicit policy"); });
		expect(h.post).toHaveBeenLastCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "bypass-permissions" }) }));
	});
	it.each(["proj-1", "__standalone__"])("uses Kimi native permissions and preserves the chosen policy when switching back in %s", async (projectId) => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex", "kimi"], agent: "codex" } };
			if (path.includes("/models")) return { data: { models: [], allowCustom: true, selectionMode: "text" } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "codex", agentConfig: { permissions: "auto" } } } } } };
		});
		h.post.mockResolvedValue({ data: { session: { id: "standalone-1" }, workerId: "proj-1-1" } });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		act(() => task.switchAgent("codex"));
		act(() => task.chooseTurnSettings({ ...task.turnSettings, approvalMode: "accept-edits" }));
		expect(task.turnSettings.approvalMode).toBe("accept-edits");
		const path = projectId === "__standalone__" ? "/api/v1/sessions" : "/api/v1/orchestrators/delegate";
		await act(async () => { await task.launch("supported permissions"); });
		expect(h.post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "accept-edits" }) }));
		act(() => task.switchAgent("kimi"));
		await waitFor(() => expect(task.agent.value).toBe("kimi"));
		expect(task.approvalModes).toEqual(["default"]);
		expect(task.turnSettings.approvalMode).toBe("default");
		expect(task.launchSnapshot().approvalMode).toBe("default");
		await act(async () => { await task.launch("hello"); });
		expect(h.post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "default" }) }));
		act(() => task.switchAgent("codex"));
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		expect(task.approvalModes).toContain("auto");
		expect(task.turnSettings.approvalMode).toBe("accept-edits");
		act(() => task.chooseTurnSettings({ ...task.turnSettings, approvalMode: "auto" }));
		await act(async () => { await task.launch("back on auto"); });
		expect(h.post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "auto" }) }));
	});
});

describe("Chat launch permission discovery recovery", () => {
	it.each(["omitted agent", "failed request"])("keeps the terminal retry reachable after %s", async (discovery) => {
		h.realPermissionDiscovery = true;
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		let answerPermissions!: (value: unknown) => void;
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } };
			if (path === "/api/v1/agents/chat/permission-modes") return new Promise((resolve) => { answerPermissions = resolve; });
			if (path.includes("/models")) return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		const delegate = vi.fn(async (options: { body: { mode?: string } }) => options.body.mode === "tui"
			? { data: { workerId: "terminal-recovery" } }
			: { error: { code: "CHAT_DRIVER_INCOMPATIBLE", message: "Codex Chat needs a newer agent version." } });
		h.post.mockImplementation(async (path: string, options) => path === "/api/v1/orchestrators/delegate" ? delegate(options) : { data: {} });
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(answerPermissions).toEqual(expect.any(Function)));
		fireEvent.change(task(), { target: { value: "Recover this launch" } });
		expect(startTask()).toBeDisabled();
		expect(delegate).not.toHaveBeenCalled();
		await act(async () => { answerPermissions(discovery === "omitted agent"
			? { data: { agents: [] } }
			: { error: { message: "Permission discovery temporarily unavailable" } }); });
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		await screen.findByText("Codex Chat needs a newer agent version.");
		fireEvent.click(await screen.findByRole("button", { name: "Create as Terminal UI" }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("terminal-recovery"));
		expect(delegate).toHaveBeenCalledTimes(2);
		expect(delegate.mock.calls[0][0].body.mode).toBeUndefined();
		expect(delegate.mock.calls[1][0].body.mode).toBe("tui");
	});
});

describe("Task interface choice (Chat or Terminal)", () => {
	const interfaceChoice = (name: "Chat" | "Terminal") => screen.getByRole("radio", { name });
	const choices = () => screen.getByRole("group", { name: "Interface" });

	/** A local project whose worker runs `agent`, with these Settings; a delegate is accepted unless `delegate` says otherwise. */
	function localInterfaceFixture({
		defaultSessionMode = "chat",
		chatHarnesses = ["codex", "claude-code", "kimi"],
		agent = "codex",
		config = {},
		delegate = async () => ({ data: { workerId: "worker-1" } }),
	}: {
		defaultSessionMode?: "chat" | "tui";
		chatHarnesses?: string[];
		agent?: string;
		config?: Record<string, unknown>;
		delegate?: (body: Record<string, unknown>) => Promise<unknown>;
	} = {}) {
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode, chatHarnesses } };
			if (path.includes("/models")) return { data: { agent, selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { id: init?.params?.path?.id ?? "proj-1", agent, config } } };
		});
		h.post.mockImplementation(async (path: string, init?: { body: Record<string, unknown> }) =>
			path === "/api/v1/orchestrators/delegate" || path === "/api/v1/sessions" ? delegate(init?.body ?? {}) : { data: {} });
	}

	async function submitTask(text = "Do the work") {
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: text } });
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));
		await waitFor(() => expect(delegated().length).toBeGreaterThan(0));
	}

	it.each([["chat", "Chat"], ["tui", "Terminal"]] as const)("starts from the Settings default session interface (%s)", async (defaultSessionMode, label) => {
		localInterfaceFixture({ defaultSessionMode });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice(label)).toHaveAttribute("aria-checked", "true"));
		expect(interfaceChoice(label === "Chat" ? "Terminal" : "Chat")).toHaveAttribute("aria-checked", "false");
		expect(interfaceChoice("Chat")).toBeEnabled();
		expect(interfaceChoice("Terminal")).toBeEnabled();
		await submitTask();
		// Following the default leaves it to the daemon, as before.
		expect(delegated()[0]).not.toHaveProperty("mode");
	});

	it("starts nothing until Settings say which interface is the default", async () => {
		localInterfaceFixture({ defaultSessionMode: "chat" });
		const answered = h.get.getMockImplementation()!;
		let answerSettings!: () => void;
		const settingsRead = new Promise<void>((resolve) => { answerSettings = resolve; });
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => {
			if (path === "/api/v1/settings") await settingsRead;
			return answered(path, init);
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		fireEvent.change(task(), { target: { value: "Do the work" } });
		// The project and agent are ready, but the toggle's Terminal is only a placeholder.
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		expect(screen.getByRole("button", { name: "Start task" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));
		expect(delegated()).toHaveLength(0);

		await act(async () => { answerSettings(); });
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
		await waitForTaskReady();
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));
		await waitFor(() => expect(delegated()).toHaveLength(1));
		// Chat is the daemon's own default, which an omitted mode starts.
		expect(delegated()[0]).not.toHaveProperty("mode");
	});

	it("keeps the effort picker when a Chat pick meets an agent that runs only in Terminal", async () => {
		localInterfaceFixture({ defaultSessionMode: "tui", chatHarnesses: ["codex"], agent: "codex" });
		const answered = h.get.getMockImplementation()!;
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => path.includes("/models")
			? { data: { agent: init?.params?.path?.agent ?? "codex", selectionMode: "catalog", allowCustom: true, models: [{ id: "model-test", label: "Model test", isDefault: true, efforts: ["low", "high"] }] } }
			: answered(path, init));
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		await userEvent.click(interfaceChoice("Chat"));
		expect(await screen.findByRole("button", { name: "Effort" })).toBeInTheDocument();
		// Claude Code has no Chat in these Settings: it locks to Terminal, and its tuning stays.
		fireEvent.click(screen.getByTestId("agent-field"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		expect(interfaceChoice("Chat")).toBeDisabled();
		expect(await screen.findByRole("button", { name: "Effort" })).toBeInTheDocument();
	});

	it("says why Start stays off when Settings cannot be read", async () => {
		localInterfaceFixture();
		const answered = h.get.getMockImplementation()!;
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) =>
			path === "/api/v1/settings" ? { error: { message: "AO daemon is starting" } } : answered(path, init));
		let launch!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			launch = useTaskLaunch({ projectId: "proj-1" });
			return null;
		}
		render(<Wrap queryClient={new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })}><Launcher /></Wrap>);
		await waitFor(() => expect(launch.remoteLoadError).toBe("AO daemon is starting"), { timeout: 5000 });
		expect(launch.canSubmit).toBe(false);
	});

	it.each([["chat", "Terminal", "tui"], ["tui", "Chat", "chat"]] as const)("sends the interface picked for this task over a %s default", async (defaultSessionMode, pick, mode) => {
		localInterfaceFixture({ defaultSessionMode });
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(interfaceChoice(pick)).toHaveAttribute("aria-checked", "false"));
		await userEvent.click(interfaceChoice(pick));
		expect(interfaceChoice(pick)).toHaveAttribute("aria-checked", "true");
		await submitTask();
		expect(delegated()[0]).toMatchObject({ agent: "codex", mode });
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("worker-1"));
	});

	it("is reachable and operable from the keyboard", async () => {
		localInterfaceFixture({ defaultSessionMode: "chat" });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
		act(() => interfaceChoice("Chat").focus());
		await userEvent.keyboard("{ArrowRight}");
		expect(interfaceChoice("Terminal")).toHaveFocus();
		await userEvent.keyboard(" ");
		expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true");
	});

	it("locks an agent without Chat to Terminal, says why, and starts it there", async () => {
		localInterfaceFixture({ defaultSessionMode: "chat", chatHarnesses: ["codex"], agent: "grok" });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		expect(interfaceChoice("Chat")).toBeDisabled();
		expect(choices()).toHaveAccessibleDescription(`${agentLabel("grok")} only runs in Terminal`);
		await submitTask();
		expect(delegated()[0]).toMatchObject({ agent: "grok", mode: "tui" });
	});

	it("locks a Chat-only agent to Chat whatever the default", async () => {
		h.agentCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent")] };
		localInterfaceFixture({ defaultSessionMode: "tui", chatHarnesses: ["unreal-agent"], agent: "unreal-agent", delegate: async () => ({ data: { session: { id: "sess-unreal" } } }) });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
		expect(interfaceChoice("Terminal")).toBeDisabled();
		expect(choices()).toHaveAccessibleDescription("Unreal Agent only runs in Chat");
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Say hello" } });
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/sessions", expect.objectContaining({
			body: expect.objectContaining({ harness: "unreal-agent", mode: "chat" }),
		})));
	});

	it("drops the Chat permission vocabulary for a Terminal task and keeps the project's policy", async () => {
		localInterfaceFixture({ defaultSessionMode: "chat", agent: "kimi", config: { worker: { agent: "kimi", agentConfig: { permissions: "auto" } } } });
		let launch!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			launch = useTaskLaunch({ projectId: "proj-1" });
			return null;
		}
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(launch.canSubmit).toBe(true));
		// Kimi's Chat runs only in its own default permissions.
		await waitFor(() => expect(launch.approvalModes).toEqual(["default"]));
		expect(launch.turnSettings.approvalMode).toBe("default");
		act(() => launch.sessionInterface.onChange("tui"));
		expect(launch.sessionInterface.value).toBe("tui");
		expect(launch.approvalModes).toBeUndefined();
		expect(launch.turnSettings.approvalMode).toBe("auto");
		expect(launch.launchSnapshot()).toMatchObject({ mode: "tui", approvalMode: undefined });
		await act(async () => { await launch.launch("In the terminal", { interfaceMode: launch.submitMode }); });
		expect(delegated()[0]).toMatchObject({ mode: "tui" });
		expect(delegated()[0]).not.toHaveProperty("approvalMode");
	});

	it("still offers the terminal when a picked Chat task cannot start in Chat, and not when Terminal was picked", async () => {
		const delegate = vi.fn(async (body: Record<string, unknown>) => body.mode === "chat"
			? { error: { code: "CHAT_DRIVER_UNAVAILABLE", message: "Codex Chat is unavailable." } }
			: { data: { workerId: "terminal-worker" } });
		localInterfaceFixture({ defaultSessionMode: "tui", delegate });
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		await userEvent.click(interfaceChoice("Chat"));
		await submitTask();
		await screen.findByText("Codex Chat is unavailable.");
		fireEvent.click(await screen.findByRole("button", { name: "Create as Terminal UI" }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("terminal-worker"));
		expect(delegate.mock.calls.map(([body]) => body.mode)).toEqual(["chat", "tui"]);
		cleanup();

		// A refusal of a task that already asked for the terminal has no terminal retry.
		const refuse = vi.fn(async () => ({ error: { code: "CHAT_AUTH_REQUIRED", message: "Sign in again." } }));
		localInterfaceFixture({ defaultSessionMode: "chat", delegate: refuse });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
		await userEvent.click(interfaceChoice("Terminal"));
		await submitTask();
		await screen.findByText("Sign in again.");
		expect(screen.queryByRole("button", { name: "Create as Terminal UI" })).toBeNull();
	});

	it("remembers a picked interface for its project while Settings keep the default it was picked over", async () => {
		localInterfaceFixture({ defaultSessionMode: "chat" });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
		await userEvent.click(interfaceChoice("Terminal"));
		await submitTask();
		await waitFor(() => expect(screen.getByRole("button", { name: "Start task" })).toBeEnabled());
		cleanup();

		// The same project opens on Terminal and sends it; another project keeps the default.
		h.post.mockClear();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		await submitTask();
		expect(delegated()[0]).toMatchObject({ mode: "tui" });
		cleanup();
		render(<Wrap><TaskComposer projectId="proj-2" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
		cleanup();

		// A new Settings default wins: the pick no longer applies, and nothing is sent for it.
		h.post.mockClear();
		localInterfaceFixture({ defaultSessionMode: "tui" });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		await submitTask();
		expect(delegated()[0]).not.toHaveProperty("mode");
		cleanup();

		// Back on a Chat default, picking Chat again forgets the Terminal pick.
		localInterfaceFixture({ defaultSessionMode: "chat" });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Terminal")).toHaveAttribute("aria-checked", "true"));
		await userEvent.click(interfaceChoice("Chat"));
		await submitTask();
		await waitFor(() => expect(screen.getByRole("button", { name: "Start task" })).toBeEnabled());
		cleanup();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(interfaceChoice("Chat")).toHaveAttribute("aria-checked", "true"));
	});
});
