import { apiErrorException } from "../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	TaskComposerView,
	type TaskComposerAgentControl,
	type TaskComposerEffortControl,
	type TaskComposerModelControl,
	type TaskComposerModelCatalog,
} from "@aoagents/product-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RequiredAgentField } from "./CreateProjectAgentSheet";
import type { ApprovalMode, ChatModel, TurnSettings } from "../types/conversation";
import { AGENT_OPTIONS, agentLabel } from "../lib/agent-options";
import type { components } from "../../api/schema";
import { apiClient, apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { captureRendererEvent } from "../lib/telemetry";
import {
	cacheAgentReadiness,
	ensureAgentReadiness,
	useAgentReadinessQuery,
} from "../hooks/useAgentReadinessQuery";
import { type FileAttachmentPayload, useFileAttachments } from "../hooks/useFileAttachments";
import { useChatPermissionModesQuery } from "../hooks/useChatPermissionModes";
import { useSettings } from "../hooks/useSettings";
import { useOfferedModels } from "../hooks/useOfferedModels";
import { isConcreteModelID, isModelSelectable, modelChoiceLabel, splitClaudeModels } from "../lib/agent-model-choices";
import { collapseModelVariants, findModelVariant, listsModelVariants, pickModelVariant } from "../lib/model-variants";
import { ToggleRow } from "./chat/AgentSwitchPicker";
import { fallbackEffort } from "../lib/effort";
import {
	buildRankedAgentOptions,
	DEFAULT_AGENT_PRIORITY_RANK,
	isLaunchableAgent,
	isReadyAgent,
	unknownAgentReadiness,
	type AgentInfo,
} from "../lib/agent-select-options";
import {
	agentModelsQueryKey,
	agentModelsQueryOptions,
	modelCatalogAuthIssue,
	refreshAgentModels,
	revalidateAgentModels,
} from "../hooks/useAgentModelsQuery";
import { useModelCatalogAuthRecovery } from "../hooks/useModelCatalogAuthRecovery";
import { useUiStore } from "../stores/ui-store";
import { ModelCatalogNotice } from "./ModelCatalogNotice";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { type EffortAvailability } from "./settings/EffortPicker";
import { COMPOSER_MENU_WIDTH, TaskEffortPicker, TaskModelPicker } from "./TaskModelControls";
import { useModelTuning } from "./settings/ModelTuningControls";
import {
	readTaskComposerPreferences,
	rememberTaskComposerInterface,
	rememberTaskComposerPreference,
	type TaskComposerAgentPreference,
	type TaskComposerInterface,
} from "../lib/task-composer-preferences";
import { TaskInterfaceControl } from "./TaskInterfaceControl";

type Project = components["schemas"]["Project"];
type DelegateAgent = components["schemas"]["DelegateTaskRequest"]["agent"];

type CreateTaskInput = {
	clientRequestId?: string;
	projectId: string;
	brief: string;
	branch?: string;
	agent?: DelegateAgent;
	model?: string;
	effort?: string;
	mode?: "chat" | "tui";
	approvalMode?: ApprovalMode;
	attachments?: FileAttachmentPayload[];
	taskPreparation?: string;
};

const CHAT_PREFLIGHT_CODES = new Set([
	"SESSION_MODE_UNSUPPORTED",
	"CHAT_DRIVER_UNAVAILABLE",
	"CHAT_DRIVER_INCOMPATIBLE",
	"CHAT_AUTH_REQUIRED",
]);

const READINESS_RECONCILE_CODES = new Set(["AGENT_BINARY_NOT_FOUND", "AGENT_AUTH_REQUIRED", "CHAT_AUTH_REQUIRED"]);

/**
 * Harnesses with no terminal interface, which start in Chat only. Settings
 * report which harnesses have Chat (chatHarnesses) but not which lack a
 * terminal, so this is the one place that says so.
 */
const CHAT_ONLY_HARNESSES: ReadonlySet<string> = new Set(["unreal-agent"]);

function cancelTaskPreparation(token: string, hostId?: string): void {
	if (!token) return;
	try {
		void (hostId ? clientForHost(hostId) : apiClient).DELETE("/api/v1/task-preparations/{token}", {
			params: { path: { token } },
		}).catch(() => { /* The host reclaims abandoned preparations after their TTL. */ });
	} catch {
		// A disconnected host will reclaim this preparation on its own TTL.
	}
}

class TaskCreateError extends Error {
	constructor(
		message: string,
		readonly code?: string,
		readonly details?: components["schemas"]["APIError"]["details"],
		readonly status?: number,
	) {
		super(message);
		this.name = "TaskCreateError";
	}
}

type FallbackAction = "tui" | "bypass-permissions";

function hasErrorDetail(details: components["schemas"]["APIError"]["details"] | undefined, key: string, value: string) {
	const values = details?.[key];
	return Array.isArray(values) && values.includes(value);
}

export type TaskComposerProps = {
	projectId?: string;
	hostId?: string;
	onCreated: (sessionId: string) => void;
	onDirtyChange?: (dirty: boolean) => void;
	onSubmittingChange?: (submitting: boolean) => void;
	autoFocusTitle?: boolean;
	createLabel?: string;
};

export type TaskLaunchOptions = {
	interfaceMode?: "chat" | "tui";
	approvalMode?: ApprovalMode;
	/** Idempotency key; a retry with the same key cannot create a second session. */
	clientRequestId?: string;
	/** Send exactly this request instead of the current picks, e.g. a retry of a send whose response was lost. */
	replay?: LaunchReplay;
	/** Files to upload with the task, in place of the ones this hook holds. */
	attachments?: FileAttachmentPayload[];
};

/** The agent, model and permission parts of a create request, saved so a retry can repeat them exactly. */
export type LaunchReplay = {
	agent?: string;
	model?: string;
	effort?: string;
	approvalMode?: ApprovalMode;
	mode?: "chat" | "tui";
};

/**
 * The New Task launch logic: which project, agent, model, and effort a task runs
 * with, and the create call for local, remote, cloud, and standalone targets.
 * The new chat page and TaskComposer render it.
 */
export function useTaskLaunch({ projectId, hostId }: {
	projectId?: string;
	hostId?: string;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const remoteConnections = useConnectedHosts();
	const hostConnected = !hostId || remoteConnections.includes(hostId);
	const [model, setModel] = useState("");
	const [mode, setMode] = useState("");
	const [effort, setEffort] = useState("");
	const [agent, setAgent] = useState("");
	const [agentTouched, setAgentTouched] = useState(false);
	const [modelTouched, setModelTouched] = useState(false);
	const [effortTouched, setEffortTouched] = useState(false);
	// Only a permission the user picks is sent; otherwise the project's own applies.
	const [approvalMode, setApprovalMode] = useState<ApprovalMode>();
	// Chat or Terminal, once the user picks one for this task.
	const [interfaceChoice, setInterfaceChoice] = useState<TaskComposerInterface>();
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const [status, setStatus] = useState<string | undefined>();
	const [errorAction, setErrorAction] = useState<"install-agent" | "choose-branch" | undefined>();
	const [branchOverride, setBranchOverride] = useState("");
	const [branchDraft, setBranchDraft] = useState("");
	useEffect(() => {
		setBranchOverride("");
		setBranchDraft("");
		setErrorAction(undefined);
		setStatus(undefined);
	}, [projectId, hostId]);
	const [fallbackAction, setFallbackAction] = useState<FallbackAction>();
	const taskPreparationRef = useRef("");
	// The preparation a send in flight will claim. Leaving the page or project does not
	// cancel it; the send does, once answered.
	const launchingPreparationRef = useRef("");
	// The prepared worktree's session id. It becomes the task's session id on send,
	// so files uploaded into it before then are already where the agent reads them.
	const [preparedSessionId, setPreparedSessionId] = useState("");
	const requestRef = useRef<{ payload: string; id: string } | undefined>(undefined);
	const {
		attachments,
		error: attachmentError,
		addFiles,
		remove: removeAttachment,
		clear: clearAttachments,
		toSettledPayload,
	} = useFileAttachments();
	const isStandalone = projectId === STANDALONE_WORKSPACE_ID;
	const preferenceContext = hostId ? `${hostId}:${projectId ?? ""}` : projectId ?? "";
	const persistedPreferences = useMemo(
		() => readTaskComposerPreferences(preferenceContext),
		[preferenceContext],
	);
	const agentDrafts = useRef<Record<string, TaskComposerAgentPreference>>({
		...persistedPreferences?.agents,
	}).current;
	const createDaemonTask = useCallback(
		async (input: CreateTaskInput): Promise<string> => {
			try {
				const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/orchestrators/delegate", {
					headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
					body: {
						clientRequestId: input.clientRequestId,
						projectId: input.projectId,
						brief: input.brief,
						...(input.branch ? { branch: input.branch } : {}),
						agent: input.agent,
						...(input.model ? { model: input.model } : {}),
						...(input.effort !== undefined ? { effort: input.effort } : {}),
						...(input.mode ? { mode: input.mode } : {}),
						...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
						...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
						...(input.taskPreparation ? { taskPreparation: input.taskPreparation } : {}),
					},
				});
				if (error) {
					throw new TaskCreateError(
						apiErrorMessage(error, t("newTask.unableToStart")),
						apiErrorCode(error),
						error.details,
					);
				}
				if (!data?.workerId) throw new Error(t("newTask.noSession"));
				void captureRendererEvent("ao.tasks.created", { project_id: input.projectId });
				return data.workerId;
			} catch (err) {
				void captureRendererEvent("ao.tasks.create_failed", { project_id: input.projectId });
				if (
					err instanceof TaskCreateError &&
					err.code &&
					READINESS_RECONCILE_CODES.has(err.code) &&
					input.agent
				) {
					try {
						cacheAgentReadiness(queryClient, await ensureAgentReadiness([input.agent], "launch", hostId), hostId);
					} catch {
						// Preserve the launch error when opportunistic reconciliation fails.
					}
				}
				throw err instanceof Error ? err : new Error(t("newTask.unableToStart"));
			}
		},
		[hostId, queryClient, t],
	);

	const createStandaloneTask = useCallback(
		async (input: CreateTaskInput): Promise<string> => {
			try {
			const displayName = input.brief.trim().slice(0, 100) || input.agent || "Standalone agent";
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/sessions", {
				headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
				body: {
					clientRequestId: input.clientRequestId,
					kind: "worker",
					harness: input.agent as components["schemas"]["SpawnSessionRequest"]["harness"],
					prompt: input.brief,
					displayName,
					model: input.model,
					...(input.effort ? { effort: input.effort } : {}),
					...(input.mode ? { mode: input.mode } : {}),
					...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
					...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
				},
			});
			if (error) {
				throw new TaskCreateError(apiErrorMessage(error, t("newTask.unableToStart")), apiErrorCode(error), error.details);
			}
			if (!data?.session.id) throw new Error(t("newTask.noSession"));
			void captureRendererEvent("ao.tasks.created", { scope: "standalone" });
			return data.session.id;
			} catch (err) {
				void captureRendererEvent("ao.tasks.create_failed", { scope: "standalone" });
				throw err instanceof Error ? err : new Error(t("newTask.unableToStart"));
			}
		},
		[hostId, t],
	);

	const createTask = useCallback(
		(input: CreateTaskInput): Promise<string> =>
			isStandalone ? createStandaloneTask(input) : createDaemonTask(input),
		[isStandalone, createStandaloneTask, createDaemonTask],
	);

	const projectQuery = useQuery({
		queryKey: hostId ? ["project", hostId, projectId] : ["project", projectId],
		enabled: Boolean(projectId) && !isStandalone,
		queryFn: async () => {
			const { data, error: apiError } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/projects/{id}", {
				params: { path: { id: projectId ?? "" } },
			});
			if (apiError) throw apiErrorException(apiError);
			if (data?.status !== "ok") throw new Error(t("newTask.configUnavailable"));
			return data.project as Project;
		},
	});
	useEffect(() => {
		const id = projectQuery.data?.id;
		if (!id) return;
		let client;
		try {
			client = hostId ? clientForHost(hostId) : apiClient;
		} catch {
			return;
		}
		let disposed = false;
		taskPreparationRef.current = "";
		setPreparedSessionId("");
		void client.POST("/api/v1/projects/{id}/tasks/prepare", {
			params: { path: { id } },
		}).then(
			({ data }) => {
				const token = data?.taskPreparation ?? "";
				if (!token) return;
				if (disposed) {
					cancelTaskPreparation(token, hostId);
					return;
				}
				taskPreparationRef.current = token;
				setPreparedSessionId(token);
			},
			() => undefined,
		);
		return () => {
			disposed = true;
			const token = taskPreparationRef.current;
			taskPreparationRef.current = "";
			setPreparedSessionId("");
			if (token !== launchingPreparationRef.current) cancelTaskPreparation(token, hostId);
		};
	}, [hostId, projectQuery.data?.id]);
	const agentsQuery = useAgentReadinessQuery(true, hostId);
	const { settings, error: settingsError } = useSettings(hostId);
	// The composer preselects the agent and model a spawn would actually use
	// instead of parking the controls on a "default" label the user has to
	// remember. Both resolved values remain directly editable.
	const projectConfig = projectQuery.data?.config as
		| {
				worker?: { agent?: string; agentConfig?: { model?: string; mode?: string; effort?: string; permissions?: string } };
				agentConfig?: { model?: string; mode?: string; effort?: string; permissions?: string };
		  }
		| undefined;
	const projectWorkerAgent = projectConfig?.worker?.agent ?? "";
	const globalDefaultAgent = projectQuery.data?.agent ?? "";
	const configuredProjectAgent = projectWorkerAgent || globalDefaultAgent;
	const agentCatalog = agentsQuery.data;
	const readyFallbackAgent = agentCatalog && (isStandalone || projectQuery.data) ? buildRankedAgentOptions({
		agents: agentCatalog.agents,
		priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
		fallbackAgents: [],
	}).find(isReadyAgent)?.id ?? "" : "";
	const configuredDefaultAgent = isStandalone ? readyFallbackAgent
		: configuredProjectAgent || readyFallbackAgent;
	const rememberedAgent = persistedPreferences?.lastAgent ?? "";
	const availableAgents = agentCatalog?.agents;
	const rememberedAgentIsAvailable = Boolean(
		availableAgents?.some((candidate) => candidate.id === rememberedAgent && (hostId ? isLaunchableAgent(candidate) : isReadyAgent(candidate))),
	);
	const defaultWorkerAgent = rememberedAgentIsAvailable ? rememberedAgent : configuredDefaultAgent;
	const selectedAgent = agent || defaultWorkerAgent;
	// Model catalogs are device-wide, so every local project reads the one catalog
	// per agent.
	const modelScope = "";
	const defaultWorkerModel =
		projectConfig?.worker?.agentConfig?.model ?? projectConfig?.agentConfig?.model ?? "";
	const defaultWorkerMode = projectConfig?.worker?.agentConfig?.mode ?? projectConfig?.agentConfig?.mode ?? "";
	const defaultWorkerEffort =
		projectConfig?.worker?.agentConfig?.effort ?? projectConfig?.agentConfig?.effort ?? "";
	const projectModelForSelectedAgent = selectedAgent === configuredProjectAgent
		? defaultWorkerModel
		: "";
	const projectModeForSelectedAgent = selectedAgent === configuredProjectAgent
		? defaultWorkerMode
		: "";
	const rememberedConfigForSelectedAgent = agentDrafts[selectedAgent];
	const rememberedModel = rememberedConfigForSelectedAgent?.model ?? "";
	const rememberedMode = rememberedConfigForSelectedAgent?.mode ?? "";
	// Shares the picker's query key, so this is the same fetch, not a second one.
	const localModelCatalogQuery = useQuery({
		...agentModelsQueryOptions(selectedAgent, modelScope, hostId),
		enabled: selectedAgent !== "",
	});
	const localCatalog = localModelCatalogQuery.data;
	const revalidationQuery = useQuery({
		queryKey: [
			"agent-model-revalidation",
			hostId ?? "",
			selectedAgent,
			modelScope,
			localCatalog?.validatedAt ?? "",
		],
		queryFn: () => revalidateAgentModels(selectedAgent, modelScope, hostId),
		enabled: selectedAgent !== "" && localCatalog?.refreshRecommended === true,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	useEffect(() => {
		if (revalidationQuery.data) {
			queryClient.setQueryData(
				agentModelsQueryKey(selectedAgent, modelScope, hostId),
				revalidationQuery.data,
			);
		}
	}, [hostId, modelScope, queryClient, revalidationQuery.data, selectedAgent]);
	const revalidationWarning = revalidationQuery.isError
		? revalidationQuery.error instanceof Error
			? revalidationQuery.error.message
			: t("settings.models.validateFailed")
		: undefined;
	const modelWarningText =
		revalidationWarning ??
		localCatalog?.warning ??
		(localModelCatalogQuery.isError
			? localModelCatalogQuery.error instanceof Error
				? localModelCatalogQuery.error.message
				: t("settings.models.loadFailed")
			: undefined);
	// A login problem behind the catalog warning gets a plain-language notice
	// with the fix in place.
	const modelAuthIssue = revalidationWarning === undefined ? modelCatalogAuthIssue(localCatalog) : undefined;
	useModelCatalogAuthRecovery(selectedAgent, hostId, modelAuthIssue);
	// Settings → Harness → Models picks the models a picker offers.
	const { models: localOfferedModels } = useOfferedModels(selectedAgent, localCatalog?.models, {
		hostId,
		keep: [model, mode, projectModelForSelectedAgent, projectModeForSelectedAgent],
	});
	const offeredModels = localOfferedModels;
	const localModelCatalog: TaskComposerModelCatalog | undefined = localCatalog
		? {
				allowCustom: localCatalog.allowCustom,
				customModelEntry: localCatalog.customModelEntry,
				models: offeredModels,
				refreshError: localCatalog.refreshError,
				refreshState: localCatalog.refreshState,
				retryAt: localCatalog.retryAt,
				selectionMode: localCatalog.selectionMode,
			}
		: undefined;
	const modelCatalog: TaskComposerModelCatalog | undefined = localModelCatalog;
	// An unmarked first row is not evidence of what the provider will run.
	const catalogModels = offeredModels.filter((item) => isConcreteModelID(item.id));
	// Automatic choices never land on a model the picker shows as unavailable.
	const selectableModels = catalogModels.filter(isModelSelectable);
	const catalogDefaultOption = selectableModels.find((item) => item.isDefault)?.id ?? "";
	const catalogUsesModes = modelCatalog?.selectionMode === "mode";
	// The model this user ran most recently.
	const lastUsedOption = selectableModels
		.filter((item) => item.lastUsedAt)
		.sort((a, b) => Date.parse(b.lastUsedAt ?? "") - Date.parse(a.lastUsedAt ?? ""))[0]?.id ?? "";
	// With nothing remembered, run, or configured, Claude Code opens on the newest Opus.
	const claudeFallbackOption =
		selectedAgent === "claude-code" && !catalogUsesModes
			? splitClaudeModels(selectableModels).current.find((item) => /opus/i.test(modelChoiceLabel(item)))?.id ?? ""
			: "";
	const rememberedModelIsValid =
		isConcreteModelID(rememberedModel) &&
		!catalogModels.some((item) => item.id === rememberedModel && !isModelSelectable(item)) &&
		Boolean(
			modelCatalog &&
				(modelCatalog.allowCustom || catalogModels.some((item) => item.id === rememberedModel)),
		);
	const projectModelIsValid = isConcreteModelID(projectModelForSelectedAgent);
	const rememberedModeIsValid =
		isConcreteModelID(rememberedMode) && catalogModels.some((item) => item.id === rememberedMode);
	// A model is always selected: the provider's default, else the first one listed.
	const catalogPick = catalogDefaultOption || selectableModels[0]?.id || "";
	// The user's pick for this project and agent, else the project's worker
	// model.
	const defaultModelForSelectedAgent =
		(rememberedModelIsValid ? rememberedModel : "") ||
		(projectModelIsValid ? projectModelForSelectedAgent : "") ||
		(!catalogUsesModes && isConcreteModelID(lastUsedOption) ? lastUsedOption : "") ||
		(catalogUsesModes ? "" : catalogDefaultOption) ||
		claudeFallbackOption ||
		(catalogUsesModes ? "" : catalogPick);
	const defaultModeForSelectedAgent =
		(rememberedModeIsValid ? rememberedMode : "") ||
		(isConcreteModelID(projectModeForSelectedAgent) ? projectModeForSelectedAgent : "") ||
		(catalogUsesModes && isConcreteModelID(lastUsedOption) ? lastUsedOption : "") ||
		(catalogUsesModes ? catalogPick : "");
	const selectedModel = model || (modelTouched ? (catalogUsesModes ? "" : catalogPick) : defaultModelForSelectedAgent);
	const selectedMode = mode || (modelTouched ? (catalogUsesModes ? catalogPick : "") : defaultModeForSelectedAgent);
	const selectedModelOrMode = (selectedModel || selectedMode).trim();
	const projectModelOrMode = projectModelForSelectedAgent || projectModeForSelectedAgent;
	const requestedModel = isStandalone
		// Standalone sessions have no project config to inherit. If the UI shows a
		// concrete catalog default, send it explicitly; otherwise the native agent
		// may launch with a different harness-owned default than the one displayed.
		? (isConcreteModelID(selectedModelOrMode) ? selectedModelOrMode : undefined)
		: selectedModelOrMode && selectedModelOrMode !== projectModelOrMode && (
				selectedModelOrMode !== catalogDefaultOption || isConcreteModelID(projectModelOrMode) ||
				(!catalogUsesModes && !projectModelOrMode)
			) ? selectedModelOrMode : undefined;
	// An effort the user chose for this project and agent.
	const rememberedEffortIsExplicit = Boolean(
		rememberedConfigForSelectedAgent &&
			Object.prototype.hasOwnProperty.call(rememberedConfigForSelectedAgent, "effort"),
	);
	const projectEffortForSelectedAgent = selectedAgent === configuredProjectAgent ? defaultWorkerEffort : "";
	const defaultEffortForSelectedAgent = rememberedEffortIsExplicit
		? (rememberedConfigForSelectedAgent?.effort ?? "")
		: projectEffortForSelectedAgent;
	// The effort shown comes from what this project remembers, so a launch sends it as a choice.
	const effortFromPreference = rememberedEffortIsExplicit;
	const { selected: effortModel } = useModelTuning({
		models: catalogModels,
		model: selectedModel,
		effort,
		onEffortChange: setEffort,
		onEffortReset: setEffort,
	});
	const effortOptions = effortModel?.efforts?.filter((option) => option && option.toLowerCase() !== "default") ?? [];
	const inheritedEffort = selectedAgent === configuredProjectAgent ? defaultWorkerEffort : "";
	const implicitEffort = inheritedEffort || effortModel?.defaultEffort || "";
	const selectedAgentLabel = availableAgents?.find((item) => item.id === selectedAgent)?.label || selectedAgent;
	const chatHarnesses = settings?.chatHarnesses;
	// Chat or Terminal: what the user picked for this task, else what they picked
	// for this project's last task while Settings default to what it was picked
	// over, else the Settings default.
	const defaultInterface: TaskComposerInterface = settings?.defaultSessionMode === "chat" ? "chat" : "tui";
	const rememberedInterface = persistedPreferences?.sessionInterface?.defaultMode === defaultInterface
		? persistedPreferences.sessionInterface.mode
		: undefined;
	const wantedInterface = interfaceChoice ?? rememberedInterface ?? defaultInterface;
	// What the agent can start in. The list is known once Settings load.
	const chatUnsupported = selectedAgent !== "" &&
		settings !== undefined &&
		!(chatHarnesses ?? []).includes(selectedAgent);
	const interfaceLock: TaskComposerInterface | undefined = CHAT_ONLY_HARNESSES.has(selectedAgent)
		? "chat"
		: chatUnsupported ? "tui" : undefined;
	const chosenInterface = interfaceLock ?? wantedInterface;
	// Chat was wanted, but this agent starts in the terminal.
	const requiresTuiFallback = wantedInterface === "chat" && interfaceLock === "tui";
	// Settings default to Chat and this agent has none. The effort picker keeps the
	// rule it had before the toggle: a pick of Chat or Terminal never changes which
	// tuning controls show, since this agent starts in the terminal either way.
	const defaultChatFallsBackToTui = defaultInterface === "chat" && interfaceLock === "tui";
	// A Chat session's permission vocabulary; a Terminal task takes AO's own modes.
	const usesChatPermissions = chosenInterface === "chat";
	const permissionDiscovery = useChatPermissionModesQuery(hostId, usesChatPermissions ? selectedAgent : undefined);
	const chatPermissionModes = permissionDiscovery.data?.get(selectedAgent);
	const projectPermissions = projectConfig?.worker?.agentConfig?.permissions ?? projectConfig?.agentConfig?.permissions;
	const wantedApproval = approvalMode ?? (APPROVAL_MODES.includes(projectPermissions as ApprovalMode) ? projectPermissions as ApprovalMode : "auto");
	// An inherited or stale choice cannot invent an ACP mode. Use the agent's
	// normal approval behavior when it has no alternatives, never implicitly bypass.
	// Keep the chosen policy intact so switching back restores it.
	const usesNativePermissions = usesChatPermissions && chatPermissionModes?.length === 1 && chatPermissionModes[0] === "default";
	const effectiveApproval = usesNativePermissions ? "default" : wantedApproval;
	// Preserve omission so the daemon can apply project and harness defaults.
	// Only a default-only catalog needs a correction in the launch payload.
	const launchApproval = usesNativePermissions ? "default" : approvalMode;
	// With no provider default for the reported levels AO picks one, shows it as
	// selected, and sends it, so the picker matches what the task runs with.
	const aoDefaultEffort = defaultChatFallsBackToTui ? undefined : fallbackEffort(effortOptions, implicitEffort);
	const effectiveEffort = effort && effort !== "default"
		? effort
		: aoDefaultEffort ?? (isStandalone && effortOptions.includes(implicitEffort) ? implicitEffort : "");
	// Cursor's effort and thinking are part of its model id; its effort button swaps the id.
	const cursorFamilies = listsModelVariants(selectedAgent)
		? collapseModelVariants((modelCatalog?.models ?? []).filter((item) => isConcreteModelID(item.id)))
		: undefined;
	const cursorChoice = cursorFamilies ? findModelVariant(cursorFamilies, selectedModel) : undefined;
	const pickCursorVariant = (want: { effort?: string; thinking?: boolean }) => {
		if (!cursorChoice) return;
		setModel(pickModelVariant(cursorChoice.family, { ...cursorChoice.variant, ...want }).id);
		setModelTouched(true);
	};
	const requestedEffort = isStandalone
		// Standalone sessions have no project role to inherit from. Send the
		// concrete effort shown by the picker even when the UI is retrying in TUI
		// mode, otherwise the native harness may use a different default.
		? (effectiveEffort || undefined)
		: effortTouched || effortFromPreference
			? !effectiveEffort || effectiveEffort === implicitEffort ? undefined : effectiveEffort
			: aoDefaultEffort;
	const effortAvailability: EffortAvailability = defaultChatFallsBackToTui
		? "launch-unavailable"
		: !effortModel || effortModel.efforts === undefined
			? "unknown"
			: effortOptions.length > 0
				? "supported"
				: "unsupported";
	// An omitted agent or failed permission probe must still reach daemon admission
	// and its default-Chat-to-TUI fallback once initial discovery settles.
	const canSubmit =
		hostConnected &&
		Boolean(projectId) &&
		(!usesChatPermissions || !permissionDiscovery.isPending) &&
		(!isStandalone || selectedAgent !== "") &&
		selectedAgent !== "" &&
		(!hostId || Boolean(agentCatalog?.agents.some((candidate) => candidate.id === selectedAgent && isLaunchableAgent(candidate)))) &&
		(isStandalone || projectQuery.data !== undefined) &&
		(!hostId || agentsQuery.isSuccess) &&
		// Until Settings load, the Chat / Terminal toggle shows a placeholder default
		// that may not be the one the daemon applies, so nothing starts from it.
		settings !== undefined;
	// Named for its remote origins; a local project that failed to load reports here too.
	// Scratchpad has no project agent to fall back to: with no ready agent, or no agent
	// list at all, a send could never start, so it says why at once.
	const standaloneAgentError = selectedAgent === ""
		? agentsQuery.error instanceof Error ? agentsQuery.error.message : agentsQuery.isSuccess ? t("newTask.noReadyAgent") : undefined
		: undefined;
	// Scratchpad never reads a project, but its disabled query still sees an entry
	// another view cached under the same key, so that entry's error is not its own.
	const projectError = isStandalone ? undefined : projectQuery.error;
	// A Settings read that keeps failing would otherwise leave Start disabled with no reason.
	const localSettingsError = settings === undefined ? settingsError : undefined;
	const remoteLoadError = !hostId ? (projectError instanceof Error ? projectError.message : standaloneAgentError ?? localSettingsError) : !hostConnected ? t("remote.hostOffline") :
		[projectError, agentsQuery.error].find((cause): cause is Error => cause instanceof Error)?.message ?? settingsError ??
			(agentsQuery.isSuccess && !agentCatalog?.agents.some(isLaunchableAgent) ? t("remote.noReadyAgent") : standaloneAgentError);
	const refreshSelectedModels = useCallback(async () => {
		const refreshed = await refreshAgentModels(selectedAgent, modelScope, hostId);
		queryClient.setQueryData(agentModelsQueryKey(selectedAgent, modelScope, hostId), refreshed);
	}, [hostId, modelScope, queryClient, selectedAgent]);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const startAgentLogin = useCallback(() => {
		openGlobalSettings("harness", {
			focusAgentId: selectedAgent,
			...(hostId ? { hostId } : {}),
			startLogin: true,
			preserveProject: true,
		});
	}, [hostId, openGlobalSettings, selectedAgent]);
	// An expired login whose refresh token is still in date needs nothing from
	// the user on this computer: its daemon lets the task start and the agent
	// renews the token as it launches. A remote host may run an older daemon
	// that still rejects the spawn for a stale catalog, so keep the notice there.
	const loginRenewsItself = modelAuthIssue === "expired" && !hostId;
	const showModelNotice = Boolean(modelAuthIssue) && !loginRenewsItself;
	const modelWarningRetries = true;
	const modelWarning = modelAuthIssue && showModelNotice ? (
		<ModelCatalogNotice
			agentLabel={selectedAgentLabel}
			issue={modelAuthIssue}
			detail={modelWarningText}
			onLogin={startAgentLogin}
			onRetry={refreshSelectedModels}
		/>
	) : modelAuthIssue ? undefined : modelWarningText;
	useEffect(() => {
		if (!agentTouched) setAgent(defaultWorkerAgent);
	}, [agentTouched, defaultWorkerAgent]);
	useEffect(() => {
		if (!modelTouched) {
			setModel(defaultModelForSelectedAgent);
			setMode(defaultModeForSelectedAgent);
		}
	}, [defaultModelForSelectedAgent, defaultModeForSelectedAgent, modelTouched]);
	useEffect(() => {
		if (!effortTouched) setEffort(defaultEffortForSelectedAgent);
	}, [defaultEffortForSelectedAgent, effortTouched]);

	useEffect(() => () => clearAttachments(), [clearAttachments]);

	// What the composer remembers for the selected agent, on a launch or on a
	// switch to another agent.
	const rememberedPreference = (on: "launch" | "agent-switch"): TaskComposerAgentPreference => {
		const modelChosen = modelTouched || rememberedModelIsValid || rememberedModeIsValid;
		const keepModel = on === "agent-switch" || modelChosen;
		return {
			model: selectedModel && keepModel ? requestedModel ?? "" : "",
			mode: selectedMode && keepModel ? requestedModel ?? "" : "",
			...(requestedEffort !== undefined ? { effort: requestedEffort } : {}),
		};
	};

	// Rejects with the create error after recording it (and any fallback) here.
	const launch = async (brief: string, { interfaceMode, approvalMode: requestedApproval, clientRequestId, replay, attachments: files }: TaskLaunchOptions = {}): Promise<string> => {
		if (!projectId || !canSubmit || isSubmitting) throw new Error(remoteLoadError ?? t("newTask.unableToStart"));

		setIsSubmitting(true);
		setError(undefined);
		setStatus(undefined);
		setErrorAction(undefined);
		setFallbackAction(undefined);
		const heldPreparation = taskPreparationRef.current;
		launchingPreparationRef.current = heldPreparation;
		let submittedPreparation = heldPreparation;
		try {
			if (selectedAgent) {
				// This check lacks the selected project's cwd and environment, so it
				// is advisory: the project-aware launch path remains authoritative.
				// It refreshes the readiness snapshot in the background rather than
				// holding the launch for a CLI probe that can take seconds.
				void Promise.resolve()
					.then(() => ensureAgentReadiness([selectedAgent], "launch", hostId))
					.then((readiness) => cacheAgentReadiness(queryClient, readiness, hostId))
					.catch(() => {});
			}
			const attachmentPayloads = files ?? await toSettledPayload();
			// One that resolved while the checks above ran is claimed too.
			submittedPreparation = heldPreparation || taskPreparationRef.current;
			launchingPreparationRef.current = submittedPreparation;
			const request: CreateTaskInput = {
				projectId,
				brief,
				...(branchOverride && !isStandalone ? { branch: branchOverride } : {}),
				...(replay ? {
					agent: replay.agent as CreateTaskInput["agent"],
					model: replay.model,
					effort: replay.effort,
					mode: replay.mode,
					approvalMode: replay.approvalMode,
				} : {
					agent: selectedAgent ? (selectedAgent as CreateTaskInput["agent"]) : undefined,
					model: requestedModel,
					// Only explicit Codex picks set this; agent changes reset it, and TUI retries preserve it.
					effort: requestedEffort,
					// The local daemon applies the default session mode itself.
					mode: interfaceMode,
					approvalMode: requestedApproval ?? launchApproval,
				}),
				attachments: attachmentPayloads.length > 0 ? attachmentPayloads : undefined,
				taskPreparation: submittedPreparation || undefined,
			};
			const { taskPreparation: _, attachments: _attachments, ...requestPayload } = request;
			const payload = JSON.stringify({ ...requestPayload, attachmentIds: attachments.map((attachment) => attachment.id) });
			if (requestRef.current?.payload !== payload) {
				requestRef.current = { payload, id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}` };
			}
			const createRequest = { ...request, clientRequestId: clientRequestId ?? requestRef.current.id };
			let sessionId: string;
			try {
				sessionId = await createTask(createRequest);
			} catch (err) {
				// A model list that went stale cannot vouch for the effort. Refresh it and
				// retry once; the same request id cannot create a second session.
				if (!(err instanceof TaskCreateError) || err.code !== "MODEL_CAPABILITIES_UNAVAILABLE") throw err;
				await refreshSelectedModels().catch(() => undefined);
				try {
					sessionId = await createTask(createRequest);
				} catch (retryErr) {
					if (!(retryErr instanceof TaskCreateError) || retryErr.code !== "MODEL_CAPABILITIES_UNAVAILABLE") throw retryErr;
					throw new TaskCreateError(
						t("newTask.modelCheckUnavailable", {
							agent: selectedAgentLabel,
							defaultValue: "Couldn't confirm {{agent}}'s models right now. Try again in a moment.",
						}),
						retryErr.code,
						undefined,
						retryErr.status,
					);
				}
			}
			const preparationAfterSubmit = taskPreparationRef.current;
			taskPreparationRef.current = "";
			// DELETE is intentionally idempotent after a successful claim. It also
			// reclaims a preparation that resolved after this submission captured its
			// token, instead of leaving that unused worktree until TTL expiry.
			cancelTaskPreparation(submittedPreparation, hostId);
			cancelTaskPreparation(preparationAfterSubmit, hostId);
			if (selectedAgent) {
				const preference = rememberedPreference("launch");
				agentDrafts[selectedAgent] = preference;
				rememberTaskComposerPreference(preferenceContext, selectedAgent, preference);
			}
			// An interface the user picked is remembered for this project, as its agent
			// is; picking the Settings default again forgets it. An agent that has only
			// one interface says nothing about the user's preference.
			if (interfaceChoice !== undefined && interfaceLock === undefined) {
				rememberTaskComposerInterface(preferenceContext, { mode: interfaceChoice, defaultMode: defaultInterface });
			}
			return sessionId;
		} catch (err) {
			const canBypassApprovals =
				err instanceof TaskCreateError &&
				err.code === "SESSION_MODE_UNSUPPORTED" &&
				hasErrorDetail(err.details, "missingCapabilities", "approvals") &&
				hasErrorDetail(err.details, "allowedApprovalModes", "bypass-permissions");
			// A task already asked for the terminal has no terminal to fall back to.
			const requestedMode = replay ? replay.mode : interfaceMode;
			setFallbackAction(
				canBypassApprovals
					? "bypass-permissions"
					: !CHAT_ONLY_HARNESSES.has(selectedAgent) && requestedMode !== "tui" &&
							err instanceof TaskCreateError &&
							Boolean(err.code && CHAT_PREFLIGHT_CODES.has(err.code))
						? "tui"
						: undefined,
			);
			// A page that has since left this preparation no longer offers it for a retry.
			if (submittedPreparation && taskPreparationRef.current !== submittedPreparation) cancelTaskPreparation(submittedPreparation, hostId);
			let message = err instanceof Error ? err.message : t("newTask.unableToStart");
			if (err instanceof TaskCreateError) {
				if (err.code === "UNSUPPORTED_MODEL") {
					if (!modelTouched && catalogDefaultOption) {
						if (catalogUsesModes) setMode(catalogDefaultOption);
						else setModel(catalogDefaultOption);
						setModelTouched(true);
						message = t("newTask.savedModelUnsupported", { defaultValue: "The saved model is unavailable. The agent default is selected. Review it and start again." });
					} else message = t("newTask.selectedModelUnsupported", { defaultValue: "The selected model is unavailable. Choose another model before starting." });
				} else if (err.code === "UNSUPPORTED_EFFORT") {
					if (!effortTouched) {
						setEffort(effortModel?.defaultEffort ?? "");
						setEffortTouched(true);
						message = t("newTask.savedEffortUnsupported", { defaultValue: "The saved effort is unavailable. The agent default is selected. Review it and start again." });
					} else message = t("newTask.selectedEffortUnsupported", { defaultValue: "The selected effort is unavailable. Choose another level before starting." });
				} else if (err.code === "AGENT_BINARY_NOT_FOUND") {
					setErrorAction("install-agent");
					message = t("newTask.agentNotInstalled", { defaultValue: "This agent is not installed. Open Agent Harnesses settings to install it, then try again." });
				} else if (err.code === "DEFAULT_BRANCH_UNRESOLVED") {
					message = t("newTask.branchUnresolved", { defaultValue: "Choose a base branch in project settings, then start again." });
				} else if (err.code === "BRANCH_ALREADY_EXISTS") {
					setErrorAction("choose-branch");
					message = err.message;
				} else if (err.code === "BRANCH_CHECKED_OUT_ELSEWHERE") {
					if (!isStandalone) {
						setErrorAction("choose-branch");
						message = t("newTask.branchInUse", { defaultValue: "That branch is open in another worktree. Choose a new branch to start this task." });
					} else message = t("newTask.branchInUseElsewhere", { defaultValue: "That branch is open elsewhere. Choose another project or try again later." });
				}
			}
			setError(message);
			throw err instanceof TaskCreateError
				? new TaskCreateError(message, err.code, err.details, err.status)
				: err instanceof Error ? err : new Error(message);
		} finally {
			launchingPreparationRef.current = "";
			setIsSubmitting(false);
		}
	};
	// The interface a plain submit asks for: the one picked (for this task or this
	// project's last), or the only one the agent has. With neither, the daemon
	// applies the Settings default itself.
	const submitMode: TaskLaunchOptions["interfaceMode"] =
		interfaceLock === "chat" || requiresTuiFallback || interfaceChoice !== undefined || rememberedInterface !== undefined
			? chosenInterface
			: undefined;
	const launchFallback = (brief: string, clientRequestId?: string, files?: FileAttachmentPayload[]) =>
		fallbackAction === "bypass-permissions"
			? launch(brief, { interfaceMode: submitMode, approvalMode: "bypass-permissions", clientRequestId, attachments: files })
			: launch(brief, { interfaceMode: "tui", clientRequestId, attachments: files });

	const changeAgent = (value: string) => {
		setError(undefined);
		setStatus(undefined);
		setErrorAction(undefined);
		setBranchOverride("");
		if (selectedAgent) agentDrafts[selectedAgent] = rememberedPreference("agent-switch");
		setAgent(value);
		setAgentTouched(true);
		setModel("");
		setMode("");
		setEffort("");
		setModelTouched(false);
		setEffortTouched(false);
	};

	// The agents the new chat page's picker offers, ranked as in New Task. Locally only
	// installed agents whose sign-in is known to be usable: an "Auth unknown" agent may
	// not start, so it stays in Harness settings. A remote host's readiness can be
	// unknown without anything being wrong, so there definite failures alone are left out.
	const agentChoices = useMemo(() => {
		const agents = agentCatalog?.agents;
		const ranked = buildRankedAgentOptions({
			agents,
			priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
			fallbackAgents: AGENT_OPTIONS.map((agent) => unknownAgentReadiness(agent, agentLabel(agent))),
		});
		return (agents ? ranked.filter(hostId ? isLaunchableAgent : startsLocally) : ranked).map(({ id, label }) => ({ id, label }));
	}, [agentCatalog?.agents, hostId]);
	const catalogProjectId = isStandalone ? "" : projectId ?? "";
	// A pick from the picker's other agents: that agent, with the model and effort chosen
	// alongside it, if any. Its catalog is cached, since the picker lists its models.
	const switchAgent = (harness: string, pick: { model?: string; effort?: string } = {}) => {
		if (harness !== selectedAgent) changeAgent(harness);
		if (pick.model) {
			// This computer's lists may name launch modes.
			const catalog = queryClient.getQueryData(agentModelsQueryOptions(harness, catalogProjectId, hostId).queryKey);
			if (catalog?.selectionMode === "mode") {
				setMode(pick.model);
				setModel("");
			} else {
				setModel(pick.model);
				setMode("");
			}
			setModelTouched(true);
		}
		if (pick.effort) {
			setEffort(pick.effort);
			setEffortTouched(true);
		}
	};

	const shownEffort = effort;
	const showEffort = cursorChoice ? cursorChoice.family.efforts.length > 1 : !defaultChatFallsBackToTui && (effortOptions.length > 0 || Boolean(shownEffort && shownEffort !== "default"));
	// The same choices in the chat composer's shape, so the new chat page can use its settings bar.
	const chatModels = useMemo<ChatModel[]>(() => catalogModels.map((item) => ({
		id: item.id,
		displayName: item.id === "auto" ? t("settings.models.autoRouteLabel") : catalogUsesModes ? modelChoiceLabel(item) : item.label,
		default: Boolean(item.isDefault),
		efforts: item.efforts,
		defaultEffort: item.defaultEffort,
	})), [catalogModels, catalogUsesModes, t]);
	const turnSettings: TurnSettings = {
		model: (selectedModel || selectedMode) || undefined,
		reasoningEffort: showEffort ? effectiveEffort || undefined : undefined,
		// Display the inherited policy even when the daemon applies it at launch.
		approvalMode: effectiveApproval,
	};
	const chooseTurnSettings = (next: TurnSettings) => {
		if ((next.model ?? "") !== (turnSettings.model ?? "")) {
			if (catalogUsesModes) {
				setMode(next.model ?? "");
				setModel("");
				setEffort("");
			} else {
				setModel(next.model ?? "");
				setMode("");
			}
			setModelTouched(true);
		}
		if ((next.reasoningEffort ?? "") !== (turnSettings.reasoningEffort ?? "")) {
			setEffort(next.reasoningEffort ?? "");
			setEffortTouched(true);
		}
		if (next.approvalMode && next.approvalMode !== turnSettings.approvalMode) setApprovalMode(next.approvalMode);
	};

	return {
		launch,
		launchFallback,
		// What a plain send would request right now, to save alongside a send.
		launchSnapshot: (): LaunchReplay => ({
			agent: selectedAgent || undefined,
			model: requestedModel,
			effort: requestedEffort,
			approvalMode: launchApproval,
			mode: submitMode,
		}),
		// The interface a plain send starts in, including the Settings default.
		effectiveInterface: (submitMode ?? settings?.defaultSessionMode ?? "tui") as "chat" | "tui",
		refreshModels: refreshSelectedModels,
		preparedSessionId,
		submitMode,
		canSubmit,
		isSubmitting,
		isDirty: modelTouched || effortTouched || interfaceChoice !== undefined || attachments.length > 0,
		// Chat or Terminal for this task. An agent with only one of them locks it, and says why.
		sessionInterface: {
			value: chosenInterface,
			lockReason: interfaceLock === "chat"
				? t("newTask.interface.chatOnly", { agent: selectedAgentLabel })
				: interfaceLock === "tui"
					? t("newTask.interface.terminalOnly", { agent: selectedAgentLabel })
					: undefined,
			disabled: isSubmitting,
			onChange: setInterfaceChoice,
		},
		error,
		status,
		errorAction: errorAction === "install-agent" ? {
			label: t("newTask.openHarnessSettings", { defaultValue: "Open Agent Harnesses" }),
			onClick: () => openGlobalSettings("harness", { focusAgentId: selectedAgent, ...(hostId ? { hostId } : {}), preserveProject: true }),
		} : errorAction === "choose-branch" ? {
			label: t("newTask.chooseNewBranch", { defaultValue: "Choose new branch" }),
			input: {
				label: t("newTask.newBranchPrompt", { defaultValue: "New branch name" }),
				value: branchDraft,
				onChange: setBranchDraft,
			},
			onClick: () => {
				if (!branchDraft.trim()) return;
				setBranchOverride(branchDraft.trim());
				setErrorAction(undefined);
				setError(undefined);
				setStatus(t("newTask.newBranchReady", { branch: branchDraft.trim(), defaultValue: "Branch {{branch}} selected for your next task." }));
			},
		} : undefined,
		remoteLoadError,
		modelWarning,
		modelWarningRetries,
		fallbackAction,
		fallbackLabel: fallbackAction === "bypass-permissions"
			? t("newTask.startWithoutApprovals", { defaultValue: "Start without approvals" })
			: t("newTask.createAsTui"),
		agent: {
			label: t("newTask.agent"),
			placeholder: t("newTask.selectAgent"),
			value: selectedAgent,
			agents: agentCatalog?.agents,
			disabled:
				isSubmitting || (agentsQuery.isFetching && agentCatalog === undefined),
			onChange: changeAgent,
		},
		model: {
			agentId: selectedAgent,
			agentLabel: selectedAgentLabel,
			projectId: isStandalone ? "" : (projectId ?? ""),
			disabled: isSubmitting,
			value: selectedModel,
			mode: selectedMode,
			catalog: modelCatalog,
			fetching: localModelCatalogQuery.isFetching,
			loading:
				selectedAgent !== "" &&
				localModelCatalogQuery.isFetching && localModelCatalogQuery.data === undefined,
			onModelChange: (value: string) => {
				setModel(value);
				setMode("");
				setModelTouched(true);
				// Effort levels are per-model, so a level the newly chosen model
				// does not advertise has to be dropped rather than carried over.
				const nextEfforts = modelCatalog?.models?.find((item) => item.id === value)?.efforts;
				setEffort((current) => (current !== "" && !nextEfforts?.includes(current) ? "" : current));
			},
			onModeChange: (value: string) => {
				setMode(value);
				setModel("");
				setModelTouched(true);
				// A mode replaces the model entirely, so no model vouches for a
				// previously chosen level any more.
				setEffort("");
			},
		},
		effort: cursorChoice ? {
			disabled: isSubmitting,
			options: cursorChoice.family.efforts,
			value: cursorChoice.variant.effort ?? "",
			onChange: (value: string) => pickCursorVariant({ effort: value }),
		} : {
			disabled: isSubmitting,
			options: effortOptions,
			value: effectiveEffort,
			onChange: (value: string) => {
				setEffort(value);
				setEffortTouched(true);
			},
		},
		attachments: {
			items: attachments.map(({ id, name, dataUrl }) => ({ id, name, previewUrl: dataUrl })),
			error: attachmentError,
			onAddFiles: (files: File[]) => void addFiles(files),
			onRemove: removeAttachment,
		},
		showEffort,
		chatModels,
		approvalModes: usesChatPermissions ? chatPermissionModes ?? [] : undefined,
		turnSettings,
		chooseTurnSettings,
		agentChoices,
		catalogProjectId,
		switchAgent,
		renderAgentControl: (control: TaskComposerAgentControl) => <DesktopAgentControl {...control} hostId={hostId} manageView="local" />,
		renderEffortControl: (control: TaskComposerEffortControl) => <TaskEffortPicker {...control} value={control.value} defaultEffort={cursorChoice ? undefined : inheritedEffort || effortModel?.defaultEffort} availability={cursorChoice ? "supported" : effortAvailability}
			footer={cursorChoice?.family.hasThinkingChoice ? <ToggleRow label={t("agentSwitch.thinking")} checked={cursorChoice.variant.thinking} onChange={(thinking) => pickCursorVariant({ thinking })} /> : undefined} />,
		renderModelControl: (control: TaskComposerModelControl) => <TaskModelPicker {...control}
			onRefresh={refreshSelectedModels}
			showFollowAgentAction={Boolean(catalogDefaultOption || !isConcreteModelID(projectModelOrMode))} />,
	};
}

export type TaskLaunch = ReturnType<typeof useTaskLaunch>;

/** Installed, with a sign-in that works, is not needed, or has credentials not yet verified. */
function startsLocally(agent: AgentInfo): boolean {
	return agent.installation.state === "installed" && (isReadyAgent(agent) || agent.authentication.state === "configured");
}

// The launch form as a standalone composer. The app starts tasks from the new
// chat page; this view keeps the launch logic exercised in isolation.
export function TaskComposer({
	projectId,
	hostId,
	onCreated,
	onDirtyChange,
	onSubmittingChange,
	autoFocusTitle,
	createLabel,
}: TaskComposerProps) {
	const { t } = useTranslation();
	const taskPlaceholder = useMemo(() => {
		const placeholders = t("newTask.taskPlaceholders" as never, { returnObjects: true }) as string[];
		return Array.isArray(placeholders)
			? (placeholders[Math.floor(Math.random() * placeholders.length)] ?? "")
			: "";
	}, [t]);
	const task = useTaskLaunch({ projectId, hostId });
	const [isPromptDirty, setIsPromptDirty] = useState(false);
	const isDirty = isPromptDirty || task.isDirty;
	const handlePromptChange = useCallback((value: string) => {
		const nextDirty = value.trim() !== "";
		setIsPromptDirty((wasDirty) => (wasDirty === nextDirty ? wasDirty : nextDirty));
	}, []);
	useEffect(() => {
		onDirtyChange?.(isDirty);
	}, [isDirty, onDirtyChange]);
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
	useEffect(() => {
		onSubmittingChange?.(task.isSubmitting);
	}, [task.isSubmitting, onSubmittingChange]);
	useEffect(() => () => onSubmittingChange?.(false), [onSubmittingChange]);
	// The hook records a failure for display, so a rejected create just stays put.
	const settle = (created: Promise<string>) => void created.then(onCreated, () => undefined);

	return (
		<TaskComposerView
			autoFocusPrompt={autoFocusTitle}
			canSubmit={task.canSubmit}
			onPromptChange={handlePromptChange}
			labels={{
				addFile: t("newTask.addFile"),
				effort: t("settings.models.effort"),
				fallbackAction: task.fallbackLabel,
				removeFile: (name) => t("newTask.removeFile", { name }),
				runsWith: t("newTask.runsWith"),
				start: createLabel ?? t("newTask.start"),
				starting: t("newTask.starting"),
				task: t("newTask.task"),
				taskPlaceholder,
			}}
			agent={task.agent}
			model={task.model}
			effort={task.effort}
			attachments={task.attachments}
			submission={{
				showFallbackAction: task.fallbackAction !== undefined,
				error: task.error ?? task.remoteLoadError ?? undefined,
				status: task.status,
				errorAction: task.errorAction,
				isSubmitting: task.isSubmitting,
				modelWarning: task.modelWarning,
				onFallbackAction: (brief) => settle(task.launchFallback(brief)),
				onSubmit: (brief) => settle(task.launch(brief, { interfaceMode: task.submitMode })),
			}}
			renderAgentControl={task.renderAgentControl}
			renderEffortControl={task.renderEffortControl}
			renderModelControl={task.renderModelControl}
			showEffort={task.showEffort}
			interfaceControl={<TaskInterfaceControl {...task.sessionInterface} />}
		/>
	);
}

const APPROVAL_MODES: ApprovalMode[] = ["default", "accept-edits", "auto", "bypass-permissions"];

// Lists only harnesses that can run, plus a way to manage them (local logins).
function DesktopAgentControl({ hostId, manageView, ...control }: TaskComposerAgentControl & { hostId?: string; manageView: "local" }) {
	const { t } = useTranslation();
	return (
		<RequiredAgentField
			{...control}
			hostId={hostId}
			manageView={manageView}
			managementLabel={t("agentSelector.manage").replace(/[.…]+$/u, "")}
			variant="chip"
			triggerClassName="composer-toolbar-option w-fit"
			contentClassName={COMPOSER_MENU_WIDTH}
		/>
	);
}
