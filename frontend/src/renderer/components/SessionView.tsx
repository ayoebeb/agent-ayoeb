import { apiErrorException } from "../lib/api-error-exception";
import { getApiBaseUrl } from "../lib/api-client";
import { baseUrlForHost } from "../lib/host-clients";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PanelRight, ShieldCheck, SquareTerminal } from "@/components/app-icons";
import { useBlocker } from "@tanstack/react-router";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { isFileViewCapture } from "../../shared/chat-file-reference";
import { BrowserPanelView, useBrowserAnnotationQueue } from "./BrowserPanel";
import { CenterPane } from "./CenterPane";
import { AgentAvatar } from "./AgentAvatar";
import { SplitCloseFocusedContext, SplitHiddenTabKeysContext } from "./split-pane-context";
import { SessionTabAgentMenuContext, SessionTabMenuButton, TabSplitMenuContext, type SessionTabAgentMenu, type TabMenuSpec, type TabSplitActions } from "./TabContextMenu";
import { useSplitPanesEnabled } from "../lib/split-panes";
import { useSessionSplitGroups, useSplitPanesStore } from "../stores/split-panes-store";
import { SplitDivider, SplitGroupTab, SplitPaneTerminal, type SplitGroupMember } from "./SplitView";
import { WorkspaceEntryIcon } from "./WorkspaceEntryIcon";
import { registerPaneDropTarget, type PaneDropResolution } from "../lib/pane-drag";
import {
	containsPoint,
	edgeAt,
	expandGroupTabOrder,
	GROUP_KEY_PREFIX,
	groupContaining,
	groupTabKey,
	halfOf,
	layoutBoxes,
	layoutCss,
	leafKeys,
	newGroupId,
	placeInGroup,
	reconcileGroups,
	SESSION_TAB_KEY,
	setRatioAt,
	splitBeside,
	toClientRect,
	ungroupById,
	withoutTab,
	type ClientRect,
	type TabGroup,
} from "../lib/pane-split";
import { createTerminalMux, muxUrlFromApiBase } from "../lib/terminal-mux";
import type { FileOpenOptions, FileViewMode } from "./FileContentPane";
import { SessionChatSurface } from "./chat/SessionChatSurface";
import { ReviewerChatSurface } from "./chat/ReviewerChatSurface";
import { ControlRoomBody } from "./crew/ControlRoomBody";
import { OrchestratorControlBar } from "./crew/OrchestratorControlBar";
import { SessionInspectorRail, initialInspectorSize, inspectorSizing, sizingGeometryEqual, INSPECTOR_SPRING_MS, INSPECTOR_SPRING_EASING, type InspectorSizing } from "./SessionInspectorRail";
import { SessionFileExplorer } from "./SessionFileExplorer";
import { FilesTopbarHostContext } from "./files-topbar-host";
import { SessionFileTab } from "./SessionFileTabs";
import { SessionFileWorkspace } from "./SessionFileWorkspace";
import { SessionFilesPopOut } from "./SessionFilesPopOut";
import { sessionBrowserUnavailable } from "../lib/artifact-preview";
import { SessionBrowserPopOut } from "./SessionBrowserPopOut";
import { SessionInspector } from "./SessionInspector";
import type { ArtifactOpenRequest } from "./SessionArtifactsView";
import { SessionTopbarActions } from "./SessionTopbarActions";
import { PageTopbar, PageTopbarTrailingAction } from "./PageTopbar";
import { SessionTopbarHost } from "./SessionTopbarPortal";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useAgentAccountLabel } from "../hooks/useAgentAccounts";
import { useBrowserView } from "../hooks/useBrowserView";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import {
	adoptedShellHandle,
	useCloseShellTerminal,
	useOpenShellTerminal,
	useRenameShellTerminal,
	useShellTerminals,
} from "../hooks/useShellTerminals";
import { useSessionInterfaceSwitch } from "../hooks/useSessionInterfaceSwitch";
import { SESSION_WORKSPACE_ID } from "../hooks/useHeldSession";
import { canResumeAgent, resumeAgentOnOpen, resumeOpenElsewhere } from "../hooks/useCanResumeAgent";
import { useImportedAgentBlock } from "../lib/session-import";
import { useSessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { conversationQueryKey, conversationSettled } from "../hooks/useConversation";
import { discardCapturedPendingFileAttachments } from "../hooks/useFileAttachments";
import {
	useRemoteSessionProjectKind,
	useWorkspaceQuery,
	useWorkspaceSession,
	workspaceQueryKeyForHost,
} from "../hooks/useWorkspaceQuery";
import { subscribeChatReveal } from "../lib/chat-context-bus";
import { apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { NewTerminalMenu, shellOpenErrorMessage, type TerminalChoice, terminalChoiceInput } from "./NewTerminalMenu";
import { clientForSessionHost } from "../lib/host-clients";
import { useHostConnection } from "../hooks/useHostConnection";
import { sessionReviewsQueryKey } from "../lib/session-reviews";
import { HOST_UNREACHABLE_CODES, sessionUiKey } from "../lib/hosts";
import { resolveSessionWorkspacePath, sessionWorkspaceFilesQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { isAbsoluteFileReference, matchWorkspaceFilePath, normalizeWorkspaceFileReference } from "../lib/workspace-file-path";
import { markFileViewerPerformance } from "../lib/file-viewer-performance";
import { filesProjectKind } from "../lib/files-review-selection";
import { aoBridge } from "../lib/bridge";
import { useChatDraftRiskReport } from "../hooks/useChatDraftRiskReport";
import {
	activateSessionFile,
	closeSessionFile,
	EMPTY_SESSION_FILE_TABS,
	openSessionFile,
 sessionFileTabKey,
	type SessionFileTabState,
} from "../lib/session-file-tabs";
import { isMacPlatform } from "../lib/platform";
import { useShell } from "../lib/shell-context";
import { cn } from "../lib/utils";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { isOrchestratorSession, sessionAgentExited, sessionIsActive, type SessionArtifact, type WorkspaceSummary } from "../types/workspace";
import { terminalTargetBelongsToSession, type TerminalTarget } from "../types/terminal";
import { useSessionMenuAvailable } from "../hooks/useAppMenuCommand";
import { focusAfterPaint, useSessionShortcut } from "../hooks/useAppShortcut";
import { openComposerModelPickerIn, toggleComposerDictationIn } from "../lib/composer-shortcuts";
import { useSessionPane, useSessionPaneRoot } from "./session-pane-context";
import { inspectorIsOpen, useResolvedTheme, useUiStore, type InspectorView } from "../stores/ui-store";
import { useSideChatsAvailable } from "../lib/side-chats";
import {
	INSPECTOR_SEPARATOR_RESERVE_PX,
	inspectorMaxWidthCss,
} from "../lib/inspector-width";

type CenterFileOpenRequest = { path?: string; source?: FileOpenOptions["source"]; annotationRange?: FileOpenOptions["annotationRange"]; previousPath?: string; commitSha?: string; editing: boolean; key: number; line?: number; mode: FileViewMode; scope?: FileOpenOptions["scope"] };
const EMPTY_AUXILIARY_TAB_ORDER: string[] = [];
// Centre-file open requests take keys from this process-wide counter, not a
// per-mount one: the display mode remembered for a request (ui-store) outlives a
// SessionView remount, so a new request must never reuse a recorded key.
let lastCenterFileRequestKey = 0;
function nextCenterFileRequestKey(): number {
	lastCenterFileRequestKey += 1;
	return lastCenterFileRequestKey;
}
// The inspector tab labels respond to the tablist's remaining width. The
// 239px tablist breakpoint plus the 76px pinned-action reserve and 10px leading
// inset gives a 325px inspector breakpoint for the animation lock.
const INSPECTOR_COMPACT_MAX_PX = 325;
const TOPBAR_SECONDARY_COMPACT_MAX_PX = 759;
const isMac = isMacPlatform();
const noDragStyle = isMac ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;

type ReviewsResponse = components["schemas"]["ListReviewsResponse"];
type ReviewerSurface = components["schemas"]["DomainReviewerSurface"];
type ReviewerTerminalTarget = { handleId: string; harness: string };
type ReviewerChatTarget = { reviewId: string; harness: string };

type BrowserPopOutPhase = "docked" | "mounting" | "open";
type BrowserPopOutState = {
	sessionId: string;
	phase: BrowserPopOutPhase;
};

function topbarSecondaryLabelMode(width: number): "compact" | "expanded" {
	return width <= TOPBAR_SECONDARY_COMPACT_MAX_PX ? "compact" : "expanded";
}

function previewRevealKey(previewUrl?: string, previewRevision?: number): string {
	const target = previewUrl?.trim();
	if (!target) return "";
	if (typeof previewRevision === "number") return `revision:${previewRevision}`;
	return `url:${target}`;
}

const BROWSER_REVEAL_ACTIONS = new Set(["open", "tab-new"]);

function browserIsVisible(sessionId: string, browserPoppedOut: boolean): boolean {
	if (browserPoppedOut) return true;
	const { inspectorSessions } = useUiStore.getState();
	return inspectorIsOpen(inspectorSessions, sessionId) && (inspectorSessions[sessionId]?.view ?? "summary") === "browser";
}

// workingReviewerSurface is the live reviewer to show when the selected one is
// idle but another is working (an agent asked a different reviewer). The
// selected reviewer fields keep meaning the session's selected reviewer.
function workingReviewerSurface(data?: ReviewsResponse): ReviewerSurface | undefined {
	const active = data?.activeReviewers ?? [];
	if (active.some((surface) => surface.reviewId === data?.reviewerSurface?.reviewId)) return undefined;
	return active[0];
}

function reviewerTerminalFromReviews(data?: ReviewsResponse, selected?: TerminalTarget): ReviewerTerminalTarget | undefined {
	// Several reviewers can run on one worker at once. The reviewer tab follows
	// whichever live reviewer the user opened (from the inspector), and
	// otherwise shows the selected reviewer, or the working one when it is idle.
	if (selected?.kind === "reviewer") {
		const opened = data?.activeReviewers?.find((surface) => surface.mode !== "chat" && surface.handleId === selected.handleId);
		if (opened?.handleId) return { handleId: opened.handleId, harness: opened.harness || selected.harness };
	}
	const working = workingReviewerSurface(data);
	if (working) return working.mode !== "chat" && working.handleId ? { handleId: working.handleId, harness: working.harness || "codex" } : undefined;
	if (data?.reviewerSurface?.mode === "chat") return undefined;
	const handleId = data?.reviewerHandleId?.trim();
	if (!handleId) return undefined;
	const latest = data?.reviews?.find((review) => review.latestRun)?.latestRun;
	return { handleId, harness: data?.reviewerHarness || latest?.harness || "codex" };
}

function reviewerChatFromReviews(data?: ReviewsResponse): ReviewerChatTarget | undefined {
	const surface = workingReviewerSurface(data) ?? data?.reviewerSurface;
	if (surface?.mode !== "chat" || !surface.reviewId) return undefined;
	return { reviewId: surface.reviewId, harness: surface.harness || "codex" };
}

type SessionViewProps = {
	sessionId: string;
	projectId?: string;
	hostId?: string;
};

// The session detail screen: terminal + git rail, with shared tab-strip chrome
// and session actions inside the center panel on every desktop platform.
// Rendered by both the project-scoped and cross-project session routes.
// The persistent shell cache owns terminal lifetime by logical session + handle:
// route switches retain the xterm instance and latest output, while a replacement
// handle gets a clean xterm/mux binding.
//
// The inspector uses the same Motion spring as the left sidebar (gap width +
// x-transform). Summary/Reviews/Files share a utility width, while Browser
// automatically grows into a co-work canvas. Chat readability clamps either
// profile before the conversation can become unusably narrow.
export function SessionView({ sessionId, projectId, hostId }: SessionViewProps) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const uiSessionId = sessionUiKey(sessionId, hostId);
	const sessionTopbarRoute = useMemo(() => ({ hostId, projectId, sessionId }), [hostId, projectId, sessionId]);
	const { baseUrl: remoteBase, label: hostLabel } = useHostConnection(hostId);
	const refreshWorkspaces = useCallback(
		() => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
		[hostId, queryClient],
	);
	const workspaceQuery = useWorkspaceQuery({ enabled: !hostId });
	const remoteSessionQuery = useWorkspaceSession(sessionId, hostId, false);
	const workspaces = hostId ? [] : workspaceQuery.data ?? [];
	const routedWorkspaces = projectId ? workspaces.filter((workspace) => workspace.id === projectId) : [];
	const listedMatches = (projectId ? routedWorkspaces : workspaces)
		.flatMap((workspace) => workspace.sessions.filter((candidate) => candidate.id === sessionId));
	const listedSession = listedMatches.length === 1 ? listedMatches[0] : undefined;
	const ambiguousRoute = listedMatches.length > 1 || Boolean(projectId && routedWorkspaces.length > 1 && !listedSession);
	const workspaceSessionQuery = useWorkspaceSession(sessionId, undefined, !hostId && !ambiguousRoute);
	const fallbackSession = !projectId || workspaceSessionQuery.data?.workspaceId === projectId
		? workspaceSessionQuery.data : undefined;
	// What a host showed last stays until a read replaces it, also across a failed
	// read or a reconnect; only a host that refuses this device takes it away.
	const remoteCode = hostId && remoteSessionQuery.error ? apiErrorCode(remoteSessionQuery.error) : undefined;
	const hostUnreachable = Boolean(hostId) && (!remoteBase || HOST_UNREACHABLE_CODES.has(remoteCode));
	const hostRefused = remoteCode === "BAD_PASSWORD" || remoteCode === "HOST_API_INCOMPATIBLE";
	const session = hostId ? (!hostRefused && remoteSessionQuery.data?.workspaceId === (projectId ?? remoteSessionQuery.data?.workspaceId) ? remoteSessionQuery.data : undefined)
		: ambiguousRoute ? undefined : listedSession ?? fallbackSession;
	// The Files review offers only what the session's kind of project has.
	const remoteWorkspaceKind = useRemoteSessionProjectKind(sessionId, hostId);
	const sessionWorkspaceKind = hostId ? remoteWorkspaceKind : workspaces.find((workspace) => workspace.id === session?.workspaceId)?.kind;
	const filesKind = session ? filesProjectKind(session, sessionWorkspaceKind) : undefined;
	const interfaceContext = hostId ?? (session ? null : undefined);
	const interfaceUi = useSessionInterfaceSwitch(sessionId, session, interfaceContext);
	const accountLabel = useAgentAccountLabel(Boolean(interfaceUi.accountMoveTarget));
	const accountSwitchingLabel = interfaceUi.accountMoveTarget
		? t("settings.agentAccounts.switching", { email: accountLabel(interfaceUi.accountMoveTarget) })
		: undefined;
	const { draftBoundaries: chatDraftBoundaries, confirmUnsafeDraftLeave } = interfaceUi;
	const remoteHostsEnabled = useUiStore((state) => state.remoteHosts);
	const setRemoteHosts = useUiStore((state) => state.setRemoteHosts);
	// One pane of sessions side by side: no inspector or in-session split, and
	// only the focused pane takes shortcuts. Every pane reports its drafts at risk.
	const pane = useSessionPane();
	const paneRoot = useSessionPaneRoot();
	useBlocker({
		disabled: chatDraftBoundaries.length === 0,
		enableBeforeUnload: chatDraftBoundaries.length > 0,
		shouldBlockFn: async (navigation) => {
			// Focusing another pane of the split moves the route, but this pane stays mounted.
			const nextParams = navigation?.next?.params as { sessionId?: string; hostId?: string } | undefined;
			if (pane?.keepsSplit(nextParams?.sessionId, nextParams?.hostId)) return false;
			const decision = await confirmUnsafeDraftLeave();
			if (decision.kind === "cancelled") {
				if (hostId && !remoteHostsEnabled) setRemoteHosts(true);
				return true;
			}
			if (decision.kind === "confirmed") {
				// Route navigation is the boundary itself, so confirmed in-flight file
				// work can be invalidated now. Interface switches defer this until the
				// exact durable transition reports completed.
				discardCapturedPendingFileAttachments(decision.pendingAttachments);
			}
			return false;
		},
	});
	useChatDraftRiskReport(chatDraftBoundaries);
	const theme = useResolvedTheme();
	const browserOnly = Boolean(session && isOrchestratorSession(session));
	// A local orchestrator has a control room and a rail of its own, with its own
	// remembered width; its checkout is browsed in the control room's Files tab.
	const localOrchestrator = browserOnly;
	// The control room (tabs, crew rail, project numbers) is the orchestrator's own
	// view of its project, so a pane of sessions side by side does not carry it.
	const controlRoom = localOrchestrator && !pane;
	const controlRoomTab = useUiStore((state) => state.controlRooms[uiSessionId]?.tab ?? "session");
	const controlRoomCovers = controlRoom && controlRoomTab !== "session";
	const setControlRoom = useUiStore((state) => state.setControlRoom);
	// The control room's tabs cover the session. Any explicit move in the workspace (a
	// file opened, a tab picked, a chat revealed or searched) brings its content
	// forward; unchanged state is a no-op, so a session without a control room is untouched.
	const bringWorkspaceForward = useCallback(() => setControlRoom(uiSessionId, { tab: "session" }), [setControlRoom, uiSessionId]);
	// Re-picking the tab that is already selected changes no state, so a click on a
	// session topbar tab brings the workspace forward on its own. The control room's
	// own tabs and the views inside its overlay are not in that strip.
	const bringWorkspaceForwardOnTabClick = useCallback(
		(event: { target: EventTarget }) => {
			if (event.target instanceof Element && event.target.closest('[data-testid="session-topbar-host"] [role="tab"]')) bringWorkspaceForward();
		},
		[bringWorkspaceForward],
	);
	const isInspectorOpen = useUiStore((state) => inspectorIsOpen(state.inspectorSessions, uiSessionId));
	const [sideChatContainer, setSideChatContainer] = useState<HTMLDivElement | null>(null);
	const sideChatsAvailable = useSideChatsAvailable(session, hostId);
	const inspectorView = useUiStore((state) => state.inspectorSessions[uiSessionId]?.view ?? "summary");
	const browserUnseen = useUiStore((state) => Boolean(state.inspectorSessions[uiSessionId]?.browserUnseen));
	const setInspectorOpenForSession = useUiStore((state) => state.setInspectorOpen);
	const toggleInspector = useUiStore((state) => state.toggleInspector);
	const setInspectorViewForSession = useUiStore((state) => state.setInspectorView);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const setFilesChangedOnly = useUiStore((state) => state.setFilesChangedOnly);
	const resetFilesSelection = useUiStore((state) => state.resetFilesSelection);
	const workspaceFileOpenRequest = useUiStore((state) => state.workspaceFileOpenRequest);
	const clearWorkspaceFileOpenRequest = useUiStore((state) => state.clearWorkspaceFileOpenRequest);
	const initializeInspectorSession = useUiStore((state) => state.initializeInspectorSession);
	const setBrowserContentRevealed = useUiStore((state) => state.setBrowserContentRevealed);
	const setBrowserUnseen = useUiStore((state) => state.setBrowserUnseen);
	const { daemonStatus } = useShell();
	const resumeStatus = useSessionInterfaceTransitionStatus(canResumeAgent(session) ? session?.id : undefined, hostId);
	const canResume = canResumeAgent(session, resumeStatus.transition) && !resumeStatus.isLoading && !resumeStatus.statusError;
	const importBlock = useImportedAgentBlock(session, hostId);
	const openedSession = useRef({ key: uiSessionId, checked: false });
	const autoResume = useMutation({
		mutationKey: ["resume-agent", "local", sessionId],
		mutationFn: resumeAgentOnOpen,
		onSettled: async (_data, _error, id) => {
			await Promise.all([
				refreshWorkspaces(),
				queryClient.invalidateQueries({ queryKey: conversationQueryKey(id) }),
			]);
		},
	});
	// True while a background resume owns the chat surface: hide the stopped
	// banner and disable sending, but keep history readable. Covers the initial
	// check (before the mutation fires) and the mutation in flight. Once checked
	// is set, only the in-flight mutation keeps it true — switching back to an
	// already-resumed session no longer flashes "Resuming agent…" while the
	// workspace query catches up with the new activity state.
	const quietResume = (autoResume.variables === sessionId && autoResume.isPending) ||
		(!usesPreviewWorkspaceData && !hostId && canResumeAgent(session, resumeStatus.transition) &&
		!resumeStatus.statusError && !importBlock.block && (openedSession.current.key !== uiSessionId || !openedSession.current.checked));
	const resumeOnOpen = autoResume.mutate;
	// This session's background resume failed; the chat shows why.
	const autoResumeFailed = !hostId && autoResume.variables === sessionId && autoResume.isError;
	useEffect(() => {
		if (openedSession.current.key !== uiSessionId) openedSession.current = { key: uiSessionId, checked: false };
		if (usesPreviewWorkspaceData || hostId || !session || daemonStatus.state !== "ready" ||
			(session.statusReadiness && session.statusReadiness !== "ready") || openedSession.current.checked) return;
		if (!session.needsResume && !sessionAgentExited(session)) {
			openedSession.current.checked = true;
			return;
		}
		if (!canResume || importBlock.block || importBlock.checking) return;
		// One attempt per route opening; a failed resume or a later agent exit
		// stays stopped rather than entering an automatic restart loop.
		openedSession.current.checked = true;
		resumeOnOpen(session.id);
	}, [canResume, daemonStatus.state, hostId, importBlock.block, importBlock.checking, resumeOnOpen, session, uiSessionId]);
	const previewBaselineRef = useRef<{ sessionId: string; key: string } | null>(null);
	const revealedBrowserCommandsRef = useRef<{ sessionId: string; commands: Set<string> }>({ sessionId: uiSessionId, commands: new Set() });
	const sessionSplitRef = useRef<HTMLDivElement | null>(null);
	const terminalLiveResizeTimerRef = useRef<number | null>(null);
	const workspaceResizeTimerRef = useRef<number | null>(null);
	const [inspectorSettledClosed, setInspectorSettledClosed] = useState(!isInspectorOpen);
	const inspectorPanelVisible = isInspectorOpen || !inspectorSettledClosed;
	const [terminalTarget, setTerminalTarget] = useState<TerminalTarget>({ kind: "worker" });
	const [reviewerChatId, setReviewerChatId] = useState<string | null>(null);
	const [browserPopOutState, setBrowserPopOutState] = useState<BrowserPopOutState>({
		sessionId,
		phase: "docked",
	});
	const [filesPoppedOut, setFilesPoppedOut] = useState(false);
	const [filesSplit, setFilesSplit] = useState(() => window.localStorage.getItem("ao.files.diffStyle") === "split");
	const [artifactRequestsBySession, setArtifactRequestsBySession] = useState<Record<string, ArtifactOpenRequest>>({});
	const [fileTabsBySession, setFileTabsBySession] = useState<Record<string, SessionFileTabState>>({});
	const fileTabs = fileTabsBySession[uiSessionId] ?? EMPTY_SESSION_FILE_TABS;
	const [dirtyFilesBySession, setDirtyFilesBySession] = useState<Record<string, Record<string, true>>>({});
	const dirtyFiles = dirtyFilesBySession[uiSessionId] ?? {};
	const [centerFileRequestsBySession, setCenterFileRequestsBySession] = useState<
		Record<string, Record<string, CenterFileOpenRequest>>
	>({});
	const consumedCenterEditingRequestsRef = useRef(new Set<string>());
	const consumedCenterLineRequestsRef = useRef(new Set<string>());
	const [auxiliaryTabOrderBySession, setAuxiliaryTabOrderBySession] = useState<Record<string, string[]>>({});
	const auxiliaryTabOrder = auxiliaryTabOrderBySession[uiSessionId] ?? EMPTY_AUXILIARY_TAB_ORDER;
	const setAuxiliaryTabOrder = useCallback(
		(nextOrder: string[]) => {
			setAuxiliaryTabOrderBySession((current) => {
				const currentOrder = current[uiSessionId] ?? [];
				const visibleKeys = new Set(nextOrder);
				let nextIndex = 0;
				const mergedOrder = currentOrder.map((key) =>
					visibleKeys.has(key) ? nextOrder[nextIndex++]! : key,
				);
				while (nextIndex < nextOrder.length) mergedOrder.push(nextOrder[nextIndex++]!);
				return { ...current, [uiSessionId]: mergedOrder };
			});
		},
		[uiSessionId],
	);
	const removeAuxiliaryTab = useCallback(
		(key: string) => {
			setAuxiliaryTabOrderBySession((current) => {
				const currentOrder = current[uiSessionId];
				if (!currentOrder?.includes(key)) return current;
				const nextOrder = currentOrder.filter((candidate) => candidate !== key);
				if (nextOrder.length === 0) {
					const { [uiSessionId]: _removed, ...rest } = current;
					return rest;
				}
				return { ...current, [uiSessionId]: nextOrder };
			});
		},
		[uiSessionId],
	);
	const browserPopOutPhase = browserPopOutState.sessionId === sessionId ? browserPopOutState.phase : "docked";
	const browserPopOutMounted = browserPopOutPhase !== "docked";
	const browserPoppedOut = browserPopOutPhase === "open";
	const [browserPopoutTopbarHost, setBrowserPopoutTopbarHost] = useState<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		if (browserPopOutPhase !== "mounting" || !browserPopoutTopbarHost) return;
		// Establish the portal destination before moving the browser. This layout
		// effect completes before paint, so the user sees one atomic geometry change
		// and the address/tabs never spend a frame underneath the native view.
		setBrowserPopOutState({ sessionId, phase: "open" });
	}, [browserPopOutPhase, browserPopoutTopbarHost, sessionId]);
	// One SessionView serves every local session, so session-scoped UI state must
	// reset on a switch. Reset during render, not in an effect: children must never
	// mount (or fetch) against the previous session's reviewer, popout, or dialog.
	const [stateSessionId, setStateSessionId] = useState(sessionId);
	if (stateSessionId !== sessionId) {
		setStateSessionId(sessionId);
		setTerminalTarget({ kind: "worker" });
		setReviewerChatId(null);
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
	}
	const stopTerminalLiveResize = useCallback(() => {
		if (terminalLiveResizeTimerRef.current !== null) {
			window.clearTimeout(terminalLiveResizeTimerRef.current);
			terminalLiveResizeTimerRef.current = null;
		}
		sessionSplitRef.current?.removeAttribute("data-terminal-live-resize");
		sessionSplitRef.current?.removeAttribute("data-inspector-label-mode");
		sessionSplitRef.current?.removeAttribute("data-topbar-secondary-label-mode");
	}, []);
	const startTerminalLiveResize = useCallback(
		(labelMode: "compact" | "expanded", topbarLabelMode: "compact" | "expanded") => {
			const split = sessionSplitRef.current;
			if (!split) return;
			if (terminalLiveResizeTimerRef.current !== null) {
				window.clearTimeout(terminalLiveResizeTimerRef.current);
			}
			split.setAttribute("data-terminal-live-resize", "true");
			split.setAttribute("data-inspector-label-mode", labelMode);
			split.setAttribute("data-topbar-secondary-label-mode", topbarLabelMode);
			terminalLiveResizeTimerRef.current = window.setTimeout(() => {
				split.removeAttribute("data-terminal-live-resize");
				split.removeAttribute("data-inspector-label-mode");
				split.removeAttribute("data-topbar-secondary-label-mode");
				terminalLiveResizeTimerRef.current = null;
			}, INSPECTOR_SPRING_MS);
		},
		[],
	);

	useEffect(() => stopTerminalLiveResize, [stopTerminalLiveResize]);

	useEffect(() => {
		if (session?.kind !== "orchestrator" || session.mode === "chat") return;
		if (session.provisionState === "failed") {
			useUiStore.getState().setProjectProvisioning(session.workspaceId, false, hostId);
		}
	}, [hostId, session?.kind, session?.mode, session?.provisionState, session?.workspaceId]);
	const reviewerQuery = useQuery({
		queryKey: sessionReviewsQueryKey(sessionId, hostId),
		enabled: Boolean(
			(hostId ? remoteBase : window.ao) && session && sessionIsActive(session) && !isOrchestratorSession(session) && session.prs.length > 0,
		),
		refetchInterval: (query) => {
			const data = query.state.data as ReviewsResponse | undefined;
			return data?.reviews?.some((review) => review.status === "running") ? 2500 : false;
		},
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/reviews", {
				params: { path: { sessionId } },
			});
			if (error) throw apiErrorException(error, "Unable to load reviews");
			return data ?? ({ reviewerHandleId: "", reviews: [], runs: [], activeReviewers: [] } satisfies ReviewsResponse);
		},
	});
	const reviewerSwitchPending = useIsMutating({
		mutationKey: [...sessionReviewsQueryKey(sessionId, hostId), "switch-reviewer"],
	}) > 0;
	const availableReviewerTerminal = reviewerTerminalFromReviews(reviewerQuery.data, terminalTarget);
	const reviewerTerminal = session && sessionIsActive(session)
		? availableReviewerTerminal
		: undefined;
	const availableReviewerChat = reviewerChatFromReviews(reviewerQuery.data);
	const reviewerChat = session && sessionIsActive(session) ? availableReviewerChat : undefined;
	// The selected reviewer chat lives on this session's daemon.
	const renderReviewerChat = (reviewId: string) => (
		<ReviewerChatSurface hideHeader hostId={hostId} hostUnreachable={hostUnreachable} workerSessionId={sessionId} reviewId={reviewId} />
	);

	// Shell terminals opened inside a session live beside its pane as extra tabs,
	// scoped to the session on screen so each session has its own shell set.
	const shellTerminalsQuery = useShellTerminals(hostId);
	const allShellTerminals = shellTerminalsQuery.data ?? [];
	const shellTerminals = useMemo(
		() => allShellTerminals.filter((shell) => shell.sessionId === sessionId),
		[allShellTerminals, sessionId],
	);
	const resolvedAuxiliaryTabOrder = useMemo(() => {
		const openFileKeys = fileTabs.openPaths.map((path) => `file:${path}`);
		const openShellKeys = shellTerminals.map((shell) => shell.handleId);
		const available = [
			...(reviewerTerminal ? [`reviewer:${reviewerTerminal.handleId}`] : []),
			...(!reviewerTerminal && reviewerChat ? [`reviewer-chat:${reviewerChat.reviewId}`] : []),
			...openFileKeys,
			...openShellKeys,
		];
		const availableKeys = new Set(available);
		// A pending shell tab keeps its place once it becomes its shell.
		const resolved = [
			...new Set(auxiliaryTabOrder.map((key) => adoptedShellHandle(key) ?? key)),
		].filter((key) => availableKeys.has(key));
		for (const key of available) {
			if (!resolved.includes(key)) resolved.push(key);
		}
		return resolved;
	}, [auxiliaryTabOrder, fileTabs.openPaths, reviewerChat, reviewerTerminal, shellTerminals]);
	useEffect(() => {
		setAuxiliaryTabOrderBySession((current) => {
			const storedOrder = current[uiSessionId] ?? [];
			const currentOrder = [...new Set(storedOrder.map((key) => adoptedShellHandle(key) ?? key))];
			const newKeys = resolvedAuxiliaryTabOrder.filter((key) => !currentOrder.includes(key));
			if (newKeys.length === 0 && currentOrder.length === storedOrder.length
				&& currentOrder.every((key, index) => key === storedOrder[index])) {
				return current;
			}
			return { ...current, [uiSessionId]: [...currentOrder, ...newKeys] };
		});
	}, [resolvedAuxiliaryTabOrder, uiSessionId]);

	const openShellTerminal = useOpenShellTerminal(hostId);
	// Split panes are a Developer mode preview; off, no split is shown and
	// turning it off mid-split puts every tab back in the strip. A project
	// orchestrator always has them: its terminals open beside its chat.
	const splitPanes = (useSplitPanesEnabled() || Boolean(session && isOrchestratorSession(session))) && !pane;
	const developerMode = useUiStore((state) => state.developerMode);
	// Tabs can be shown together: they merge into one group tab in the strip and
	// the screen splits into one pane per member, where any pane can split
	// again. Every view stays mounted where it is and is only placed into its
	// pane, so terminals, chats and editors survive each move.
	// Layouts live in the split panes store and are remembered across reloads;
	// members that did not come back (a file tab, a closed shell) drop out
	// when the tabs are reconciled.
	const storedGroups = useSessionSplitGroups(uiSessionId);
	const splittableKeys = useMemo(
		() => new Set([SESSION_TAB_KEY, ...resolvedAuxiliaryTabOrder]),
		[resolvedAuxiliaryTabOrder],
	);
	// Until the shell list loads, an absent shell is unknown rather than closed.
	const shellListKnown = shellTerminalsQuery.data !== undefined;
	// Placeholders of shells being opened that the shell list has shown.
	const seenPendingShellsRef = useRef(new Set<string>());
	for (const key of splittableKeys) if (key.startsWith(PENDING_SHELL_KEY_PREFIX)) seenPendingShellsRef.current.add(key);
	const groups = useMemo(() => {
		if (!splitPanes) return EMPTY_TAB_GROUPS;
		if (!shellListKnown) return storedGroups;
		// A shell opened into a split is a placeholder until the daemon answers:
		// keep its pane until the list shows it, then follow it to the shell it
		// becomes. One that left the list without becoming a shell failed to
		// open, and is dropped like a closed shell.
		let available: ReadonlySet<string> = splittableKeys;
		for (const group of storedGroups) {
			for (const key of leafKeys(group.root)) {
				if (!key.startsWith(PENDING_SHELL_KEY_PREFIX) || adoptedShellHandle(key) || available.has(key)) continue;
				if (seenPendingShellsRef.current.has(key)) continue;
				available = new Set([...available, key]);
			}
		}
		return reconcileGroups(storedGroups, available, adoptedShellHandle);
	}, [shellListKnown, splitPanes, splittableKeys, storedGroups]);
	const updateGroups = useCallback(
		(update: (current: TabGroup[]) => TabGroup[]) => useSplitPanesStore.getState().updateGroups(uiSessionId, update),
		[uiSessionId],
	);
	// A closed member leaves its group; a group of one becomes a plain tab.
	// While split panes are off the stored layouts are kept for when they return.
	useEffect(() => {
		if (splitPanes && groups !== storedGroups) updateGroups(() => groups);
	}, [groups, splitPanes, storedGroups, updateGroups]);
	const groupedKeysSignature = groups.flatMap((group) => leafKeys(group.root)).join("\n");
	const groupedKeySet = useMemo<ReadonlySet<string>>(
		() => new Set(groupedKeysSignature ? groupedKeysSignature.split("\n") : []),
		[groupedKeysSignature],
	);
	// The tab the selection points at. A grouped tab shows its whole group,
	// with its own pane focused.
	const selectedTabKey = fileTabs.activePath
		? `file:${fileTabs.activePath}`
		: reviewerChatId
			? `reviewer-chat:${reviewerChatId}`
			: terminalTargetBelongsToSession(terminalTarget, sessionId)
				? terminalTabKey(terminalTarget)
				: SESSION_TAB_KEY;
	const shownGroup = groupContaining(groups, selectedTabKey);
	const singleAuxiliaryTabOrder = useMemo(
		() => resolvedAuxiliaryTabOrder.filter((key) => !groupedKeySet.has(key)),
		[groupedKeySet, resolvedAuxiliaryTabOrder],
	);
	// Strip order: a group stands where its first member stood, or first when
	// it holds the session's own tab.
	const mainAuxiliaryTabOrder = useMemo(() => {
		if (groups.length === 0) return resolvedAuxiliaryTabOrder;
		const placed = new Set<string>();
		const order: string[] = [];
		const place = (group: TabGroup) => {
			if (placed.has(group.id)) return;
			placed.add(group.id);
			order.push(groupTabKey(group));
		};
		for (const group of groups) if (leafKeys(group.root).includes(SESSION_TAB_KEY)) place(group);
		for (const key of resolvedAuxiliaryTabOrder) {
			const group = groupedKeySet.has(key) ? groupContaining(groups, key) : undefined;
			if (group) place(group);
			else order.push(key);
		}
		for (const group of groups) place(group);
		return order;
	}, [groupedKeySet, groups, resolvedAuxiliaryTabOrder]);
	const setMainAuxiliaryTabOrder = useCallback(
		(order: string[]) => setAuxiliaryTabOrder(expandGroupTabOrder(order, groups)),
		[groups, setAuxiliaryTabOrder],
	);
	// While a group is on screen, the session's own surface shows its own view
	// (chat or agent terminal); the other members have panes of their own.
	const mainActiveFilePath = shownGroup || !fileTabs.activePath ? null : fileTabs.activePath;
	const mainReviewerChatId = shownGroup ? null : reviewerChatId;
	const closeShellTerminal = useCloseShellTerminal(hostId);
	const renameShellTerminal = useRenameShellTerminal(hostId);
	const activeShellTerminalHandleId = useUiStore((state) => state.activeShellTerminalHandleId);
	const setActiveShellTerminal = useUiStore((state) => state.setActiveShellTerminal);
	const setVisibleTerminalKind = useUiStore((state) => state.setVisibleTerminalKind);
	const clearVisibleTerminalKind = useUiStore((state) => state.clearVisibleTerminalKind);
	const renameShellTerminalByHandle = useCallback(
		(handleId: string, title: string) => renameShellTerminal.mutate({ handleId, title }),
		[renameShellTerminal],
	);

	// Scoped to the session on screen so the daemon roots the shell in that
	// session's worktree (the project id is only the fallback when the session's
	// workspace can no longer be resolved).
	// A menu row names a shell and whether it runs as administrator; a click or
	// shortcut passes nothing (or its event) and opens the default shell as user.
	const addShellTerminal = useCallback((choice?: TerminalChoice) => {
		const shell = openShellTerminal.open({
			projectId: session?.workspaceId,
			sessionId,
			...terminalChoiceInput(choice),
		});
		if (!shell) return;
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
		setActiveShellTerminal(shell.handleId);
		setTerminalTarget({
			generation: shell.createdAt,
			kind: "shell",
			handleId: shell.handleId,
			sessionId,
			title: shell.title,
		});
	}, [
		openShellTerminal,
		sessionId,
		session?.workspaceId,
		setActiveShellTerminal,
		uiSessionId,
	]);

	const activateAuxiliaryTab = useCallback(
		(key?: string) => {
			if (key?.startsWith("file:")) {
				const path = key.slice("file:".length);
				setActiveShellTerminal(null);
				setTerminalTarget({ kind: "worker" });
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
				}));
				return;
			}
			if (reviewerTerminal && key === `reviewer:${reviewerTerminal.handleId}`) {
				setActiveShellTerminal(null);
				setTerminalTarget({
					kind: "reviewer",
					handleId: reviewerTerminal.handleId,
					harness: reviewerTerminal.harness,
					sessionId,
				});
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				return;
			}
			if (reviewerChat && key === `reviewer-chat:${reviewerChat.reviewId}`) {
				setActiveShellTerminal(null);
				setTerminalTarget({ kind: "worker" });
				setReviewerChatId(reviewerChat.reviewId);
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				return;
			}
			const shell = shellTerminals.find((candidate) => candidate.handleId === key);
			if (shell) {
				setActiveShellTerminal(shell.handleId);
				setTerminalTarget({
					generation: shell.createdAt,
					kind: "shell",
					handleId: shell.handleId,
					sessionId,
					title: shell.title,
				});
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				return;
			}
			setActiveShellTerminal(null);
			setTerminalTarget({ kind: "worker" });
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
			}));
		},
		[reviewerChat, reviewerTerminal, sessionId, shellTerminals, setActiveShellTerminal, uiSessionId],
	);
	const adjacentAuxiliaryTab = useCallback(
		(closingKey: string) => {
			const closingIndex = singleAuxiliaryTabOrder.indexOf(closingKey);
			if (closingIndex < 0) return undefined;
			return singleAuxiliaryTabOrder[closingIndex - 1] ?? singleAuxiliaryTabOrder[closingIndex + 1];
		},
		[singleAuxiliaryTabOrder],
	);

	const selectShellTerminal = useCallback(
		(handleId: string) => {
			const shell = shellTerminals.find((s) => s.handleId === handleId);
			if (!shell) return;
			setReviewerChatId(null);
			setActiveShellTerminal(shell.handleId);
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
			}));
			setTerminalTarget({
				generation: shell.createdAt,
				kind: "shell",
				handleId: shell.handleId,
				sessionId,
				title: shell.title,
			});
		},
		[sessionId, shellTerminals, setActiveShellTerminal, uiSessionId],
	);

	const closeShellTerminalByHandle = useCallback(
		(handleId: string) => {
			if (terminalTarget.kind === "shell" && terminalTarget.handleId === handleId) {
				// Match the visible mixed strip, not the shell-only creation order.
				activateAuxiliaryTab(adjacentAuxiliaryTab(handleId));
			} else if (activeShellTerminalHandleId === handleId) {
				setActiveShellTerminal(null);
			}
			closeShellTerminal.mutate(handleId, {
				onSuccess: () => removeAuxiliaryTab(handleId),
				onError: (error) => {
					if (apiErrorCode(error) === "SHELL_TERMINAL_NOT_FOUND") removeAuxiliaryTab(handleId);
				},
			});
		},
		[
			activeShellTerminalHandleId,
			activateAuxiliaryTab,
			adjacentAuxiliaryTab,
			closeShellTerminal,
			removeAuxiliaryTab,
			setActiveShellTerminal,
			terminalTarget,
		],
	);

	// Selecting the session's own pane also drops the active shell, so the effect
	// above does not immediately pull the view back to that shell.
	const selectSessionTerminal = useCallback(() => {
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "worker" });
		setReviewerChatId(null);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
	}, [setActiveShellTerminal, uiSessionId]);
	// "Ask in chat" from a file tab brings the session's Chat surface forward.
	useEffect(
		() => subscribeChatReveal(uiSessionId, () => {
			bringWorkspaceForward();
			selectSessionTerminal();
		}),
		[bringWorkspaceForward, selectSessionTerminal, uiSessionId],
	);
	const selectReviewerTerminal = useCallback((target: ReviewerTerminalTarget) => {
		setReviewerChatId(null);
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "reviewer", handleId: target.handleId, harness: target.harness, sessionId });
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
	}, [sessionId, setActiveShellTerminal, uiSessionId]);
	const selectReviewerChat = useCallback((reviewId: string) => {
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "worker" });
		setReviewerChatId(reviewId);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
	}, [setActiveShellTerminal, uiSessionId]);
	// Reveal the requested transcript before it scrolls to the palette hit.
	const chatFocusRequest = useUiStore((state) => {
		const request = state.chatMessageFocusRequest;
		return request?.sessionId === uiSessionId ? request : undefined;
	});
	useEffect(() => {
		// A Stand card's turn only exists in a chat; a terminal session opens as it is.
		if (chatFocusRequest?.turn && session?.mode !== "chat") return;
		// A search hit is an explicit move to the transcript: bring it over the control room too.
		if (chatFocusRequest) bringWorkspaceForward();
		if (chatFocusRequest?.reviewId) selectReviewerChat(chatFocusRequest.reviewId);
		else if (chatFocusRequest && session?.mode === "chat") selectSessionTerminal();
	}, [bringWorkspaceForward, chatFocusRequest, session?.mode, selectReviewerChat, selectSessionTerminal]);
	const openCenterFile = useCallback(
		(path: string, options?: FileOpenOptions) => {
			const filePath = path;
			// Live paths retain their existing identities; snapshots coexist with them.
			path = sessionFileTabKey(path, options?.source);
			// Opening a file (even one already active) must show it over the control room.
			bringWorkspaceForward();
			setReviewerChatId(null);
			setActiveShellTerminal(null);
			setTerminalTarget({ kind: "worker" });
			const key = nextCenterFileRequestKey();
			setCenterFileRequestsBySession((current) => {
				const sessionRequests = current[uiSessionId] ?? {};
				if (dirtyFiles[path] && sessionRequests[path]) return current;
				return {
					...current,
					[uiSessionId]: {
						...sessionRequests,
						[path]: {
							path: filePath,
							source: options?.source,
 annotationRange: options?.annotationRange ? {...options.annotationRange,requestKey:key}:undefined,
							previousPath: options?.previousPath,
							commitSha: options?.commitSha,
							editing: options?.editing ?? false,
							key,
							line: options?.line,
							mode: options?.mode ?? "file",
							scope: options?.scope,
						},
					},
				};
			});
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: openSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
			}));
		},
		[bringWorkspaceForward, setActiveShellTerminal, uiSessionId, dirtyFiles],
	);

	const markCenterFileEditingConsumed = useCallback((path: string, requestKey: number) => {
		consumedCenterEditingRequestsRef.current.add(`${uiSessionId}:${path}:${requestKey}`);
	}, [uiSessionId]);
	const markCenterFileLineConsumed = useCallback((path: string, requestKey: number) => {
		consumedCenterLineRequestsRef.current.add(`${uiSessionId}:${path}:${requestKey}`);
	}, [uiSessionId]);
	const setCenterFileDirty = useCallback((path: string, dirty: boolean) => {
		setDirtyFilesBySession((current) => {
			const sessionFiles = current[uiSessionId] ?? {};
			if (dirty) {
				if (sessionFiles[path]) return current;
				return { ...current, [uiSessionId]: { ...sessionFiles, [path]: true } };
			}
			if (!sessionFiles[path]) return current;
			const nextSessionFiles = { ...sessionFiles };
			delete nextSessionFiles[path];
			return { ...current, [uiSessionId]: nextSessionFiles };
		});
	}, [uiSessionId]);
	const activateCenterFile = useCallback((path: string) => {
		setReviewerChatId(null);
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "worker" });
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
		}));
	}, [setActiveShellTerminal, uiSessionId]);
	// Closed file tabs, newest last, so ⌘⇧T can bring them back.
	const closedFilePathsRef = useRef<Record<string, string[]>>({});
	const closeCenterFile = useCallback((path: string) => {
		const closed = (closedFilePathsRef.current[uiSessionId] ??= []);
		closed.push(path);
		if (closed.length > 20) closed.shift();
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: closeSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
		}));
		if (fileTabs.activePath === path) {
			activateAuxiliaryTab(adjacentAuxiliaryTab(`file:${path}`));
		}
		removeAuxiliaryTab(`file:${path}`);
	}, [activateAuxiliaryTab, adjacentAuxiliaryTab, fileTabs.activePath, removeAuxiliaryTab, uiSessionId]);
	// The shell layout owns opening (it is mounted on every route, so the button
	// and ⌘T / Ctrl+T work everywhere); this view only follows the result. When a new
	// shell becomes active while a session is on screen, switch the pane to it —
	// that is what makes the shortcut feel like it opened a terminal *here*.
	useEffect(() => {
		if (!activeShellTerminalHandleId) return;
		const shell = shellTerminals.find((s) => s.handleId === activeShellTerminalHandleId);
		if (!shell) return;
		if (terminalTarget.kind === "shell" && terminalTarget.handleId === shell.handleId &&
			terminalTarget.generation === shell.createdAt && terminalTarget.title === shell.title &&
			!fileTabs.activePath && !reviewerChatId) return;
		selectShellTerminal(shell.handleId);
	}, [activeShellTerminalHandleId, fileTabs.activePath, reviewerChatId, selectShellTerminal, shellTerminals, terminalTarget]);
	// A tab selected while it was pending follows it to the shell it became.
	// Only what still points at the pending tab moves: the user may have
	// selected another tab in the meantime.
	useEffect(() => {
		const adoptedActive = activeShellTerminalHandleId ? adoptedShellHandle(activeShellTerminalHandleId) : undefined;
		if (adoptedActive) {
			setActiveShellTerminal(adoptedActive);
			return;
		}
		if (terminalTarget.kind !== "shell") return;
		const adoptedTarget = adoptedShellHandle(terminalTarget.handleId);
		if (adoptedTarget && shellTerminals.some((shell) => shell.handleId === adoptedTarget)) {
			selectShellTerminal(adoptedTarget);
		}
	}, [activeShellTerminalHandleId, selectShellTerminal, setActiveShellTerminal, shellTerminals, terminalTarget]);

	// If the pane is pointed at a shell that is not in THIS session's strip — e.g.
	// after navigating to a different session whose globally-active shell belongs
	// elsewhere — fall back to the session's own pane rather than render a tab
	// that isn't shown here.
	useEffect(() => {
		setTerminalTarget((current) =>
			current.kind === "shell" && !shellTerminals.some((s) => s.handleId === current.handleId)
				? { kind: "worker" }
				: current,
		);
	}, [shellTerminals]);
	// Reviewer selection belongs to the tab, not its replaceable controller.
	// Keep it through switch teardown, then follow the replacement surface.
	useEffect(() => {
		if ((!reviewerChatId && terminalTarget.kind !== "reviewer") || !reviewerQuery.isFetched || reviewerSwitchPending) return;
		if (availableReviewerChat) {
			if (reviewerChatId !== availableReviewerChat.reviewId) selectReviewerChat(availableReviewerChat.reviewId);
		} else if (availableReviewerTerminal) {
			if (terminalTarget.kind !== "reviewer" || terminalTarget.handleId !== availableReviewerTerminal.handleId || terminalTarget.harness !== availableReviewerTerminal.harness) {
				selectReviewerTerminal(availableReviewerTerminal);
			}
		} else {
			selectSessionTerminal();
		}
	}, [availableReviewerChat, availableReviewerTerminal, reviewerChatId, reviewerQuery.isFetched, reviewerSwitchPending, selectReviewerChat, selectReviewerTerminal, selectSessionTerminal, terminalTarget]);
	const isOrchestrator = session ? isOrchestratorSession(session) : false;
	const hasInspector = Boolean(session) && !pane;
	const inspectorWidthScope = localOrchestrator ? uiSessionId : undefined;
	const sizing = useMemo(() => inspectorSizing(inspectorView, inspectorWidthScope), [inspectorView, inspectorWidthScope]);
	const browserEntryWidthFloorRef = useRef<number | null>(null);

	// Arm the shared width transition before the selected inspector surface
	// changes its CSS variable. Browser becomes a co-work canvas; utility views
	// return to their stable rail width on the same spring as the shell sidebar.
	const armWorkspaceTransition = useCallback(() => {
		const split = sessionSplitRef.current;
		if (!split) return;
		if (workspaceResizeTimerRef.current !== null) window.clearTimeout(workspaceResizeTimerRef.current);
		split.setAttribute("data-workspace-resizing", "true");
		void split.offsetWidth;
		workspaceResizeTimerRef.current = window.setTimeout(() => {
			split.removeAttribute("data-workspace-resizing");
			workspaceResizeTimerRef.current = null;
		}, INSPECTOR_SPRING_MS);
	}, []);

	useEffect(
		() => () => {
			if (workspaceResizeTimerRef.current !== null) window.clearTimeout(workspaceResizeTimerRef.current);
			sessionSplitRef.current?.removeAttribute("data-workspace-resizing");
		},
		[],
	);

	const prepareWorkspaceProfile = useCallback(
		(nextSizing: InspectorSizing) => {
			armWorkspaceTransition();
			const groupWidth = sessionSplitRef.current?.clientWidth || window.innerWidth;
			const availableWidth = Math.max(0, groupWidth - INSPECTOR_SEPARATOR_RESERVE_PX);
			const targetInspectorWidth = Number.parseFloat(initialInspectorSize(nextSizing, availableWidth));
			startTerminalLiveResize(
				targetInspectorWidth <= INSPECTOR_COMPACT_MAX_PX ? "compact" : "expanded",
				topbarSecondaryLabelMode(Math.max(0, availableWidth - targetInspectorWidth)),
			);
		},
		[armWorkspaceTransition, startTerminalLiveResize],
	);

	const transitionInspectorView = useCallback(
		(next: InspectorView) => {
			if (next === inspectorView) return;
			if (next === "browser") {
				const currentWidth = Number(window.localStorage.getItem(sizing.storageKey));
				browserEntryWidthFloorRef.current = Number.isFinite(currentWidth) ? currentWidth : null;
			} else {
				browserEntryWidthFloorRef.current = null;
			}
			const nextSizing = inspectorSizing(next, inspectorWidthScope);
			if (!sizingGeometryEqual(sizing, nextSizing)) prepareWorkspaceProfile(nextSizing);
			setInspectorViewForSession(uiSessionId, next);
		},
		[
			inspectorView,
			inspectorWidthScope,
			prepareWorkspaceProfile,
			uiSessionId,
			setInspectorViewForSession,
			sizing,
		],
	);

	const newTerminalError = openShellTerminal.error ? shellOpenErrorMessage(openShellTerminal.error, t) : undefined;
	const newTerminalFailureKey = openShellTerminal.isError ? openShellTerminal.submittedAt : undefined;
	// An orchestrator's terminal opens beside its chat; a worker's opens as a tab.
	const openTerminalFromMenu = useCallback(
		(choice: TerminalChoice) => {
			if (isOrchestrator && splitPanes) splitNewTerminalRef.current("right", choice);
			else addShellTerminal(choice);
		},
		[addShellTerminal, isOrchestrator, splitPanes],
	);
	const newShellTerminalAction = useMemo(() => {
		if (!session) return null;
		return (
			<NewTerminalMenu
				failure={newTerminalError}
				failureKey={newTerminalFailureKey}
				hostId={hostId}
				onOpen={openTerminalFromMenu}
				shortcutHint={!isOrchestrator}
			/>
		);
	}, [addShellTerminal, hostId, isOrchestrator, newTerminalError, newTerminalFailureKey, openTerminalFromMenu, session, t]);
	const fileAnnotation = useFileAnnotation(sessionId, { hostId });
	const centerFileTabs = useMemo(
		() =>
			fileTabs.openPaths.map((path) => ({
				key: `file:${path}`,
				content: (
					<SessionFileTab
						active={mainActiveFilePath === path}
						dirty={Boolean(dirtyFiles[path])}
						onActivate={() => activateCenterFile(path)}
						onClose={() => closeCenterFile(path)}
						path={centerFileRequestsBySession[uiSessionId]?.[path]?.path ?? path}
						sourceLabel={
							centerFileRequestsBySession[uiSessionId]?.[path]?.source?.kind === "snapshot"
								? (centerFileRequestsBySession[uiSessionId]?.[path]?.source as { label?: string })?.label
								: undefined
						}
					/>
				),
				onSelect: () => activateCenterFile(path),
				onClose: () => closeCenterFile(path),
				menu: {
					kind: "file",
					tabKey: `file:${path}`,
					onClose: () => closeCenterFile(path),
					file: {
						path: centerFileRequestsBySession[uiSessionId]?.[path]?.path ?? path,
						remote: Boolean(hostId),
						sessionId,
						source: centerFileRequestsBySession[uiSessionId]?.[path]?.source,
					},
				} satisfies TabMenuSpec,
			})),
		[activateCenterFile, closeCenterFile, dirtyFiles, mainActiveFilePath, fileTabs.openPaths, centerFileRequestsBySession, uiSessionId, hostId, sessionId],
	);

	// A group without the session's tab is selected like a workspace tab. With
	// it, the session surface is on screen and stays the selected tab there.
	const activeWorkspaceTabKey = mainActiveFilePath
		? `file:${mainActiveFilePath}`
		: shownGroup && !leafKeys(shownGroup.root).includes(SESSION_TAB_KEY)
			? groupTabKey(shownGroup)
			: undefined;
	const previewUrl = session?.previewUrl?.trim() || undefined;
	const previewRevision = session?.previewRevision;
	const browserSlotVisible = Boolean(
		session &&
			hasInspector &&
			(browserPoppedOut || (inspectorPanelVisible && inspectorView === "browser")),
	);
	useEffect(() => {
		if (hostId && remoteBase && browserSlotVisible) void remoteSessionQuery.refetch();
	}, [hostId, remoteBase, browserSlotVisible, remoteSessionQuery.refetch]);
	const terminated = session ? !sessionIsActive(session) : false;
	// A completed session's HTML artifact is static output the daemon keeps
	// serving, so an artifact preview the user opened stays visible; every other
	// preview of a terminated session is a stale DB fact and is still torn down.
	const browserTerminated = sessionBrowserUnavailable(session, hostId);
	const browserView = useBrowserView({
		sessionId: uiSessionId,
		origin: hostId ? { hostId, sessionId, proxyBase: remoteBase ?? "", label: hostLabel || undefined } : undefined,
		active: browserSlotVisible,
		poppedOut: browserPoppedOut,
		terminated: browserTerminated,
		sessionEnded: session?.isTerminated,
		previewUrl,
		previewRevision,
	});
	const browserAnnotationQueue = useBrowserAnnotationQueue({
		sessionId: session?.id,
		hostId,
		sourcePreviewUrl: session?.previewUrl,
		navUrl: browserView.navState.url,
	});
	const browserViewId = browserView.viewId;
	useEffect(
		() =>
			window.ao?.browser.onClosePanel((targetViewId) => {
				if (!browserViewId || targetViewId !== browserViewId) return;
				setBrowserPopOutState({ sessionId, phase: "docked" });
				setInspectorOpenForSession(uiSessionId, false);
			}),
		[browserViewId, sessionId, uiSessionId, setInspectorOpenForSession],
	);
	const browserUrl = browserView.navState.url.trim();
	// A terminated session's `previewUrl` is a stale DB fact; useBrowserView
	// suppresses and destroys the live preview for it, so it must not count as
	// content here either — otherwise a merged/terminated session with an old
	// preview auto-opens Browser onto a view the hook has already torn down.
	const hasBrowserContent = !browserTerminated && Boolean(previewUrl || browserUrl);

	// Entering a session for the first time ever always starts on Summary. This
	// must fire exactly once per session's *lifetime*, not once per "was this
	// the last session I looked at" or "is this view currently mounted" — so
	// the initialized flag lives in the ui-store (inspectorSessions[sessionId])
	// rather than a component-local ref, and survives both re-entering a
	// different previously-visited session and unmounting/remounting this view
	// entirely (e.g. across route transitions). Treat browser content that
	// already existed when the route resolved as the baseline for that visit;
	// only preview work arriving afterward may reveal Browser automatically.
	useLayoutEffect(() => {
		if (!session) return;
		initializeInspectorSession(uiSessionId, hasBrowserContent, hasInspector, localOrchestrator);
	}, [hasBrowserContent, hasInspector, localOrchestrator, session, uiSessionId, initializeInspectorSession]);

	// Keep rejecting another session's shell/reviewer handle here as well, so it
	// can never be cached under the destination session.
	const routedTerminalTarget = terminalTargetBelongsToSession(terminalTarget, sessionId) && !shownGroup
		? terminalTarget
		: ({ kind: "worker" } satisfies TerminalTarget);
	// Chat surface stays mounted in chat mode for worker, reviewer, and shell
	// targets. A terminal pane (reviewer or shell) renders as a tab inside the
	// chat surface, so opening one never costs the user the conversation.
	const chatTargetKind = routedTerminalTarget.kind;
	const renderedSessionMode = interfaceUi.renderedMode;
	const showChatSurface =
		session !== undefined &&
		(renderedSessionMode === "chat" || session.needsResume) &&
		(chatTargetKind === "worker" || chatTargetKind === "reviewer" || chatTargetKind === "shell");
	const chatViewActive =
		session?.mode === "chat" &&
		(hostId ? Boolean(remoteBase) : daemonStatus.state === "ready") &&
		routedTerminalTarget.kind === "worker" &&
		(!activeShellTerminalHandleId ||
			(shellTerminalsQuery.data !== undefined &&
				!shellTerminals.some((shell) => shell.handleId === activeShellTerminalHandleId))) &&
		!mainReviewerChatId &&
		!mainActiveFilePath;

	// Routes the selection to a tab; a grouped tab brings its group with it.
	const selectTab = useCallback(
		(key: string) => (key === SESSION_TAB_KEY ? selectSessionTerminal() : activateAuxiliaryTab(key)),
		[activateAuxiliaryTab, selectSessionTerminal],
	);
	// ⌘D's action, set further down; tab menus and the orchestrator's new
	// terminal menu reuse it.
	const splitNewTerminalRef = useRef<(side: "right" | "bottom", choice?: TerminalChoice) => void>(() => undefined);
	// Tab menus split their tab beside the one on screen, as dropping it on
	// that pane's edge does; the tab on screen splits off a new terminal, as
	// ⌘D does. Only while split panes are on.
	const splitTabMenu = useMemo(() => {
		if (!splitPanes) return undefined;
		return (key: string): TabSplitActions => {
			const anchor = selectedTabKey;
			if (key === anchor) {
				if (!session || isOrchestrator) return {};
				return {
					right: () => splitNewTerminalRef.current("right"),
					down: () => splitNewTerminalRef.current("bottom"),
					newTerminal: true,
				};
			}
			if (!splittableKeys.has(anchor) || !splittableKeys.has(key)) return {};
			const split = (side: "right" | "bottom") => () => {
				updateGroups((current) => splitBeside(current, anchor, key, side));
				selectTab(key);
			};
			return { right: split("right"), down: split("bottom") };
		};
	}, [isOrchestrator, selectTab, selectedTabKey, session, splitPanes, splittableKeys, updateGroups]);
	const splitScreenRef = useRef<HTMLDivElement | null>(null);
	// Clicking into a pane focuses its member, as clicking its name does. This
	// listens natively: terminals are portaled from the shared cache, so React
	// would deliver their events elsewhere, while the topbar strip (portaled
	// the other way) is outside this element and never counts.
	const focusPaneRef = useRef<(key: string) => void>(() => undefined);
	focusPaneRef.current = (key) => {
		if (shownLayout?.leaves.has(key) && key !== selectedTabKey) selectTab(key);
	};
	useEffect(() => {
		const onPointerDown = (event: PointerEvent) => {
			const screen = splitScreenRef.current;
			const pane = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-split-pane]") : null;
			if (screen && pane?.dataset.splitPane && screen.contains(pane)) focusPaneRef.current(pane.dataset.splitPane);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => document.removeEventListener("pointerdown", onPointerDown, true);
	}, []);
	const centerColumnRef = useRef<HTMLDivElement | null>(null);
	const splitDropStateRef = useRef<SplitDropState | null>(null);
	splitDropStateRef.current = { groups, shownGroup, selectedTabKey, splittableKeys, selectTab, updateGroups };
	useEffect(
		() =>
			!splitPanes ? undefined : registerPaneDropTarget({
				// Other tabs come to the tab on screen; it never leaves itself. A
				// member of the group on screen can still move within or out of it.
				canDrag: (key) => {
					const state = splitDropStateRef.current;
					if (!splitScreenRef.current || !state?.splittableKeys.has(key)) return false;
					return key !== state.selectedTabKey || Boolean(state.shownGroup);
				},
				resolve: (key, x, y) => {
					const state = splitDropStateRef.current;
					return state ? resolveSplitDrop(state, splitScreenRef.current, centerColumnRef.current, key, x, y) : null;
				},
			}),
		[splitPanes],
	);
	const shownGroupId = shownGroup?.id;
	const resizeSplit = useCallback(
		(path: string, ratio: number) => {
			if (!shownGroupId) return;
			updateGroups((current) => {
				let changed = false;
				const next = current.map((group) => {
					if (group.id !== shownGroupId) return group;
					const root = setRatioAt(group.root, path, ratio);
					if (root === group.root) return group;
					changed = true;
					return { ...group, root };
				});
				return changed ? next : current;
			});
		},
		[shownGroupId, updateGroups],
	);
	const shownLayout = useMemo(() => (shownGroup ? layoutCss(shownGroup.root) : null), [shownGroup]);
	const paneStyle = (key: string): CSSProperties => {
		const box = shownLayout?.leaves.get(key);
		return box ? { position: "absolute", ...box } : FULL_PANE_STYLE;
	};
	// The reviewer chat stays mounted while it is a member of a split, so it
	// survives moving between panes and leaving its group's tab. Otherwise it
	// is only mounted while selected, as before split panes.
	const groupedReviewerChatId = reviewerChat && groupedKeySet.has(`reviewer-chat:${reviewerChat.reviewId}`) ? reviewerChat.reviewId : null;
	const retainedReviewerChatId = reviewerChatId ?? groupedReviewerChatId;
	const reviewerPaneKey = retainedReviewerChatId ? `reviewer-chat:${retainedReviewerChatId}` : undefined;
	const reviewerInPane = Boolean(reviewerPaneKey && shownLayout?.leaves.has(reviewerPaneKey));
	const reviewerVisible = reviewerInPane || Boolean(retainedReviewerChatId && mainReviewerChatId === retainedReviewerChatId);
	const sessionPaneHidden = Boolean(shownLayout && !shownLayout.leaves.has(SESSION_TAB_KEY));
	const paneCreateMux = useMemo(
		() => (remoteBase ? () => createTerminalMux(muxUrlFromApiBase(remoteBase)) : undefined),
		[remoteBase],
	);
	const paneDaemonReady = hostId ? Boolean(remoteBase) : daemonStatus.state === "ready";
	const paneTerminalTarget = (key: string): TerminalTarget | undefined => {
		if (reviewerTerminal && key === `reviewer:${reviewerTerminal.handleId}`) {
			return { kind: "reviewer", handleId: reviewerTerminal.handleId, harness: reviewerTerminal.harness, sessionId };
		}
		const shell = shellTerminals.find((candidate) => candidate.handleId === key);
		return shell
			? { kind: "shell", handleId: shell.handleId, generation: shell.createdAt, sessionId, title: shell.title }
			: undefined;
	};
	// A group remembers the member last focused, so its tab names that member
	// and selecting it returns there.
	useEffect(() => {
		if (!shownGroup || shownGroup.focus === selectedTabKey) return;
		const id = shownGroup.id;
		updateGroups((current) => current.map((group) => (group.id === id ? { ...group, focus: selectedTabKey } : group)));
	}, [selectedTabKey, shownGroup, updateGroups]);
	// Closing a pane (⌘W, or the ✕ on its group tab) keeps the rest of the
	// split on screen. The session's own pane and reviewers are not closable,
	// so they return to the strip as tabs of their own.
	const closePaneRef = useRef<(key: string) => void>(() => undefined);
	closePaneRef.current = (key) => {
		const group = groupContaining(groups, key);
		if (!group) return;
		const members = leafKeys(group.root);
		const index = members.indexOf(key);
		const sibling = selectedTabKey === key ? (members[index - 1] ?? members[index + 1]) : undefined;
		if (key.startsWith("file:")) {
			const path = key.slice("file:".length);
			const closed = (closedFilePathsRef.current[uiSessionId] ??= []);
			closed.push(path);
			if (closed.length > 20) closed.shift();
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: closeSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
			}));
			removeAuxiliaryTab(key);
		} else if (shellTerminals.some((shell) => shell.handleId === key)) {
			if (activeShellTerminalHandleId === key) setActiveShellTerminal(null);
			closeShellTerminal.mutate(key, {
				onSuccess: () => removeAuxiliaryTab(key),
				onError: (error) => {
					if (apiErrorCode(error) === "SHELL_TERMINAL_NOT_FOUND") removeAuxiliaryTab(key);
				},
			});
		} else {
			updateGroups((current) => withoutTab(current, key));
		}
		if (sibling) selectTab(sibling);
	};
	// A different tab, file or reviewer becoming the selection (from the strip, the
	// Files inspector, a new terminal) shows that content over the control room.
	const previousSelectedTabKey = useRef(selectedTabKey);
	useEffect(() => {
		if (previousSelectedTabKey.current === selectedTabKey) return;
		previousSelectedTabKey.current = selectedTabKey;
		bringWorkspaceForward();
	}, [bringWorkspaceForward, selectedTabKey]);
	const selectedTabKeyRef = useRef(selectedTabKey);
	selectedTabKeyRef.current = selectedTabKey;
	const closePane = useCallback((key: string) => closePaneRef.current(key), []);
	const closeFocusedPane = useCallback(() => closePaneRef.current(selectedTabKeyRef.current), []);

	// The group tabs only change with the groups, the selection and the
	// members' names, so the strips do not redo their work on every render.
	const sessionLabel = session ? (isOrchestrator ? t("shell.orchestrator") : session.title) : t("terminal.noSession");
	const sessionProvider = session?.provider;
	const reviewerHarness = reviewerTerminal?.harness ?? reviewerChat?.harness;
	const groupWorkspaceTabs = useMemo(() => {
		const groupMember = (key: string): SplitGroupMember => {
			const onSelect = () => selectTab(key);
			const onClose = () => closePane(key);
			if (key === SESSION_TAB_KEY) {
				return {
					key,
					onSelect,
					onClose,
					label: sessionLabel,
					icon: sessionProvider ? <AgentAvatar className="size-icon-sm!" decorative provider={sessionProvider} /> : null,
				};
			}
			if (key.startsWith("file:")) {
				const path = key.slice("file:".length);
				const request = centerFileRequestsBySession[uiSessionId]?.[path];
				const sourceLabel = request?.source?.kind === "snapshot" ? (request.source as { label?: string }).label : undefined;
				const name = `${(request?.path ?? path).split("/").pop() || path}${sourceLabel ? ` · ${sourceLabel}` : ""}`;
				return { key, onSelect, onClose, label: name, icon: <WorkspaceEntryIcon className="size-icon-sm shrink-0" kind="file" name={name} /> };
			}
			if (key.startsWith("reviewer")) {
				return {
					key,
					onSelect,
					onClose,
					label: t("terminal.reviewer"),
					icon: reviewerHarness ? <AgentAvatar className="size-icon-sm!" decorative provider={reviewerHarness} /> : null,
				};
			}
			const shell = shellTerminals.find((candidate) => candidate.handleId === key);
			// Like a strip tab, a local shell shows the agent running in it (a
			// Developer Mode preview); the group tab looks the agent up.
			const tracksAgent = developerMode && shell && !shell.optimistic && !shell.hostId;
			return {
				key,
				onSelect,
				onClose,
				label: shell?.title ?? key,
				icon: shell?.elevated ? (
					<ShieldCheck aria-label={t("terminal.adminTooltip")} className="size-icon-sm text-status-in-review" />
				) : (
					<SquareTerminal aria-hidden="true" className="size-icon-sm" />
				),
				agentHandleId: tracksAgent ? key : undefined,
			};
		};
		const groupFocus = (group: TabGroup) => {
			const members = leafKeys(group.root);
			return group.focus && members.includes(group.focus) ? group.focus : members[0]!;
		};
		// The focused member's own tab menu, below the group's Ungroup. A
		// member's title is not edited in the group tab, so it has no rename.
		const memberMenu = (key: string, shown: boolean): TabMenuSpec | undefined => {
			const filePath = key.startsWith("file:") ? key.slice("file:".length) : undefined;
			const request = filePath ? centerFileRequestsBySession[uiSessionId]?.[filePath] : undefined;
			const base = { tabKey: key, closeShortcut: shown, onClose: () => closePane(key) };
			if (key === SESSION_TAB_KEY) {
				if (!session) return { ...base, kind: "plain" };
				const canArchive = !isOrchestrator && sessionIsActive(session);
				return { ...base, kind: "session", session, canArchive };
			}
			if (filePath) {
				return { ...base, kind: "file", file: { path: request?.path ?? filePath, remote: Boolean(hostId), sessionId, source: request?.source } };
			}
			return { ...base, kind: "plain" };
		};
		return groups.map((group) => ({
			key: groupTabKey(group),
			content: (
				<SplitGroupTab
					active={group === shownGroup}
					focusedKey={group === shownGroup ? selectedTabKey : groupFocus(group)}
					members={leafKeys(group.root).map(groupMember)}
					menu={{
						kind: "group",
						onUngroup: () => updateGroups((current) => ungroupById(current, group.id)),
						member: memberMenu(group === shownGroup ? selectedTabKey : groupFocus(group), group === shownGroup),
					}}
				/>
			),
			onSelect: () => selectTab(groupFocus(group)),
		}));
	}, [
		centerFileRequestsBySession,
		closePane,
		developerMode,
		groups,
		hostId,
		isOrchestrator,
		reviewerHarness,
		selectTab,
		selectedTabKey,
		session,
		sessionId,
		sessionLabel,
		sessionProvider,
		shellTerminals,
		shownGroup,
		t,
		uiSessionId,
		updateGroups,
	]);


	// ⌘D opens a new terminal to the right of the focused pane and ⌘⇧D one
	// below it, splitting the tab on screen if it is not split yet.
	// An orchestrator reaches it only from its new terminal menu: its shortcuts
	// and tab menus stay off.
	splitNewTerminalRef.current = (side, choice) => {
		if (!session || !splitPanes) return;
		const anchor = splittableKeys.has(selectedTabKey) ? selectedTabKey : SESSION_TAB_KEY;
		const shell = openShellTerminal.open({
			projectId: session.workspaceId,
			sessionId,
			...terminalChoiceInput(choice),
		});
		if (!shell) return;
		const key = shell.handleId;
		updateGroups((current) => splitBeside(current, anchor, key, side));
		setReviewerChatId(null);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
		setActiveShellTerminal(key);
		setTerminalTarget({ generation: shell.createdAt, kind: "shell", handleId: key, sessionId, title: shell.title });
	};
	useSessionShortcut("split-shell-terminal", () => splitNewTerminalRef.current("right"), splitPanes && Boolean(session) && !isOrchestrator);
	useSessionShortcut("split-shell-terminal-down", () => splitNewTerminalRef.current("bottom"), splitPanes && Boolean(session) && !isOrchestrator);

	const mainWorkspaceTabs = useMemo(
		() => (groupWorkspaceTabs.length ? [...centerFileTabs, ...groupWorkspaceTabs] : centerFileTabs),
		[centerFileTabs, groupWorkspaceTabs],
	);
	useEffect(() => {
		if (!chatViewActive) return;
		const viewId = crypto.randomUUID();
		let left = false;
		let refreshed = false;
		let pending = Promise.resolve();
		const setViewActive = async (active: boolean) => {
			try {
				const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/chat-view", {
					params: { path: { sessionId } },
					body: { viewId, active },
				});
				if (error) throw error;
				// Remote conversations already refresh every two seconds. A ready or
				// working chat hears every change through events, and a wake emits
				// one, so only a chat still waking or stopped is refreshed here;
				// refreshing a settled one reloaded every page it had on each return.
				if (active && !left && !refreshed && !hostId) {
					refreshed = true;
					if (!conversationSettled(queryClient, sessionId)) {
						void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
					}
					void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
				}
			} finally {
				// Release a late registration too; leaving must not wait on wake.
				if (active && left) void setViewActive(false).catch(() => {});
			}
		};
		// A window nobody can see (minimized, hidden in the tray) is not a view: its
		// lease would keep the provider awake for as long as the app runs, days on
		// end. Hidden releases the lease; showing the window takes it again, which
		// wakes a chat that fell asleep meanwhile.
		const windowHidden = () => document.visibilityState === "hidden";
		const renewView = () => {
			pending = pending.catch(() => {}).then(() => {
				return left || windowHidden() ? undefined : setViewActive(true);
			});
			return pending;
		};
		const refreshAfterWakeError = () => {
			if (left || hostId) return;
			void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
		};
		const onVisibilityChange = () => {
			if (left) return;
			if (windowHidden()) {
				// The chat may sleep now; reading it again on return is the wake's refresh.
				refreshed = false;
				pending = pending.catch(() => {}).then(() => (windowHidden() ? setViewActive(false) : undefined));
				void pending.catch(() => {});
				return;
			}
			void renewView().catch(refreshAfterWakeError);
		};
		void renewView().catch(refreshAfterWakeError);
		const renewal = window.setInterval(() => { void renewView().catch(refreshAfterWakeError); }, 10_000);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			left = true;
			window.clearInterval(renewal);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			void setViewActive(false).catch(() => {});
		};
	}, [chatViewActive, hostId, queryClient, sessionId]);
	// A local session's tab menus hold the interface switch and, in a terminal, its agent
	const agentWorking = chatDraftBoundaries.length > 0 || session?.isTerminated === true ||
		session?.activity?.state === "active" || session?.activity?.state === "waiting_input" || session?.activity?.state === "blocked";
	// The agent rows apply while there is a switch to offer, or a terminal's
	// agent to pick and no switch running. Then the tab also shows its ⋮ button;
	// otherwise the running switch's status takes the tab's action slot.
	const sessionTabAgentMenu = useMemo<SessionTabAgentMenu | undefined>(() => {
		if (!session) return undefined;
		const picksAgent = interfaceUi.target === "chat" && !interfaceUi.switchControl;
		if (!interfaceUi.switchAction && !picksAgent) return undefined;
		return { session, hostId, blocked: agentWorking, switchTarget: interfaceUi.target, switchAction: interfaceUi.switchAction };
	}, [agentWorking, hostId, interfaceUi.switchAction, interfaceUi.switchControl, interfaceUi.target, session]);
	const sessionTabActions = sessionTabAgentMenu
		? <SessionTabMenuButton key={uiSessionId} />
		: session ? (interfaceUi.switchControl ?? null) : null;
	const sessionHeaderActions = (
		<div
			className="session-topbar-session-chrome workspace-topbar-actions flex shrink-0 items-center"
			data-compact-session-chrome="false"
		>
			{hostLabel ? <span className="max-w-40 truncate px-3 text-xs text-muted-foreground" title={hostId}>{hostLabel}</span> : null}
			<SessionTopbarActions route={sessionTopbarRoute} />
		</div>
	);
	// While an interface switch runs, its status replaces the tab menu and stays visible.
	const sessionTabActionPinned = Boolean(interfaceUi.switchControl && !interfaceUi.switchAction);

	// The pane shows one terminal at a time, so selecting a shell or the reviewer
	// takes the agent's terminal off screen while the route still points here.
	// Publish which one is showing: the notification runtime lives outside this
	// subtree and must not treat "on the session route" as "watching the agent".
	useEffect(() => {
		setVisibleTerminalKind(uiSessionId, reviewerChatId ? "reviewer" : routedTerminalTarget.kind);
		return () => clearVisibleTerminalKind(uiSessionId);
	}, [clearVisibleTerminalKind, reviewerChatId, routedTerminalTarget.kind, uiSessionId, setVisibleTerminalKind]);

	const prepareFilesInspector = useCallback(() => {
		if (browserOnly) return;
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
		// A worker opens on its changes.
		setFilesChangedOnly(uiSessionId, true);
		transitionInspectorView("files");
		setInspectorOpenForSession(uiSessionId, true);
	}, [browserOnly, sessionId, uiSessionId, setFilesChangedOnly, setInspectorOpenForSession, transitionInspectorView]);

	const fetchWorkspaceFiles = useCallback(async () => {
		return queryClient.fetchQuery(
			sessionWorkspaceFilesQueryOptions(sessionId, t("files.error.loadWorkspace"), hostId),
		);
	}, [hostId, queryClient, sessionId, t]);

	const handleOpenArtifact = useCallback(
		(target: { feedback?: boolean; path: string }) => {
			setBrowserPopOutState({ sessionId, phase: "docked" });
			setFilesPoppedOut(false);
			transitionInspectorView("artifacts");
			setInspectorOpenForSession(uiSessionId, true);
			setArtifactRequestsBySession((current) => ({
				...current,
				[uiSessionId]: { feedback: target.feedback, path: target.path, key: (current[uiSessionId]?.key ?? 0) + 1 },
			}));
		},
		[sessionId, setInspectorOpenForSession, transitionInspectorView, uiSessionId],
	);

	// A file written moments ago, or one past the artifact list cap, is not in
	// the cached session, and the Files inspector can only show listed
	// artifacts. Refresh once before deciding it cannot be opened.
	const revealResolvedArtifact = useCallback(
		async (path: string) => {
			const listed = (artifacts: SessionArtifact[] | undefined) => artifacts?.some((artifact) => artifact.path === path) ?? false;
			if (!listed(session?.artifactFiles)) {
				await refreshWorkspaces();
				const refreshed = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId))
					?.flatMap((workspace) => workspace.sessions)
					.find((candidate) => candidate.id === sessionId);
				if (!listed(refreshed?.artifactFiles)) return false;
			}
			handleOpenArtifact({ path });
			return true;
		},
		[handleOpenArtifact, hostId, queryClient, refreshWorkspaces, session?.artifactFiles, sessionId],
	);

	const revealResolvedWorkspaceFile = useCallback(
		async (rawPath: string, options?: FileOpenOptions) => {
			const reference = normalizeWorkspaceFileReference(rawPath);
			if (!isAbsoluteFileReference(reference)) {
				const data = await fetchWorkspaceFiles();
				openCenterFile(matchWorkspaceFilePath(rawPath, data.files ?? []), options);
				return;
			}
			// The renderer is never told where a session's worktree lives, so the
			// daemon decides which root an absolute path belongs to.
			const resolved = await resolveSessionWorkspacePath(sessionId, reference, hostId);
			if (resolved?.kind === "workspace") {
				openCenterFile(resolved.path, options);
				return;
			}
			if (resolved?.kind === "artifact" && await revealResolvedArtifact(resolved.path)) return;
			// Outside the session, or the daemon could not say. Nothing shows the
			// path belongs here, so open it as written and let the file pane say
			// so, rather than a workspace file that happens to share its name.
			openCenterFile(reference, options);
		},
		[fetchWorkspaceFiles, hostId, openCenterFile, revealResolvedArtifact, sessionId],
	);

	const handleOpenFiles = useCallback(() => {
		markFileViewerPerformance("files-click");
		// Opens on the checked-out branch's default review: its uncommitted
		// changes, or its commits when the worktree is clean.
		resetFilesSelection(uiSessionId);
		prepareFilesInspector();
		void fetchWorkspaceFiles();
	}, [fetchWorkspaceFiles, prepareFilesInspector, resetFilesSelection, uiSessionId]);

	const handleOpenReviewFile = useCallback(
		(target: { line?: number; path: string }) => {
			void revealResolvedWorkspaceFile(target.path, { line: target.line, mode: "diff" });
		},
		[revealResolvedWorkspaceFile],
	);

	const handleOpenFile = useCallback(
		(path: string, line?: number) => {
			void revealResolvedWorkspaceFile(path, { line, mode: "file" });
		},
		[revealResolvedWorkspaceFile],
	);

	const handleArtifactRequestConsumed = useCallback((key: number) => {
		setArtifactRequestsBySession((current) => {
			const request = current[uiSessionId];
			if (!request || request.key !== key || !request.feedback) return current;
			return {
				...current,
				[uiSessionId]: { ...request, feedback: undefined },
			};
		});
	}, [uiSessionId]);
	useEffect(() => {
		if (!workspaceFileOpenRequest || !session) return;
		if (sessionUiKey(workspaceFileOpenRequest.sessionId, workspaceFileOpenRequest.hostId) !== uiSessionId) return;
		const { line, nonce, path, source } = workspaceFileOpenRequest;
		if (source === "artifact") {
			handleOpenArtifact({ path });
		} else {
			handleOpenFile(path, line);
		}
		clearWorkspaceFileOpenRequest(nonce);
	}, [
		clearWorkspaceFileOpenRequest,
		handleOpenArtifact,
		handleOpenFile,
		openCenterFile,
		prepareFilesInspector,
		session,
		uiSessionId,
		workspaceFileOpenRequest,
	]);

	const handleToggleFilesPopOut = useCallback(
		(next: boolean) => {
			if (next) setBrowserPopOutState({ sessionId, phase: "docked" });
			setFilesPoppedOut(next);
			transitionInspectorView("files");
			setInspectorOpenForSession(uiSessionId, true);
		},
		[sessionId, uiSessionId, setInspectorOpenForSession, transitionInspectorView],
	);

	const handleToggleBrowserPopOut = useCallback(
		(next: boolean) => {
			if (next) setFilesPoppedOut(false);
			setBrowserPopOutState((current) => {
				if (next) {
					if (current.sessionId === sessionId && current.phase !== "docked") return current;
					return { sessionId, phase: "mounting" };
				}
				if (current.sessionId !== sessionId || current.phase === "docked") return current;
				return { sessionId, phase: "docked" };
			});
		},
		[sessionId],
	);

	useEffect(() => {
		if (!hasInspector) return;
		const current = useUiStore.getState().inspectorSessions[uiSessionId];
		if (browserOnly) {
			if (terminated && current?.browserUnseen) setBrowserUnseen(uiSessionId, false);
			return;
		}
		if (!hasBrowserContent) {
			if (current?.browserContentRevealed) setBrowserContentRevealed(uiSessionId, false);
			else if (current?.browserUnseen) setBrowserUnseen(uiSessionId, false);
			return;
		}
		if (current?.browserContentRevealed) return;
		setBrowserContentRevealed(uiSessionId, true);
	}, [
		hasBrowserContent,
		browserOnly,
		hasInspector,
		previewRevision,
		uiSessionId,
		setBrowserContentRevealed,
		setBrowserUnseen,
		terminated,
	]);

	const revealBrowserPanel = useCallback(() => {
		setBrowserContentRevealed(uiSessionId, true);
		setBrowserUnseen(uiSessionId, false);
		if (browserIsVisible(uiSessionId, browserPoppedOut)) return;
		setFilesPoppedOut(false);
		transitionInspectorView("browser");
		setInspectorOpenForSession(uiSessionId, true);
	}, [browserPoppedOut, uiSessionId, setBrowserContentRevealed, setBrowserUnseen, transitionInspectorView, setInspectorOpenForSession]);

	useEffect(() => {
		if (!hasInspector) return;
		const previewKey = previewRevealKey(previewUrl, previewRevision);
		const baseline = previewBaselineRef.current;
		if (!baseline || baseline.sessionId !== uiSessionId) {
			previewBaselineRef.current = { sessionId: uiSessionId, key: previewKey };
			return;
		}
		if (baseline.key === previewKey) return;
		previewBaselineRef.current = { sessionId: uiSessionId, key: previewKey };
		if (!previewKey || terminated) return;
		// Only the routed session mounts SessionView. A new explicit preview
		// reveals its panel; entering a session with an existing target does not.
		revealBrowserPanel();
	}, [
		hasInspector,
		previewRevision,
		previewUrl,
		uiSessionId,
		terminated,
		revealBrowserPanel,
	]);

	// Explicit open commands reveal once per command. A fast command's start
	// and finish can share a React render, so either event can consume its ID.
	// Later completion and UI changes must not override a user's close. Only a
	// command whose start arrived while this session was on screen counts: one
	// begun while the user was elsewhere would otherwise pop Browser open a
	// moment after they switch in.
	useEffect(() => {
		if (revealedBrowserCommandsRef.current.sessionId !== uiSessionId) {
			revealedBrowserCommandsRef.current = { sessionId: uiSessionId, commands: new Set() };
		}
		if (!hasInspector || terminated) return;
		const activity = browserView.agentBrowserActivity;
		if (activity && BROWSER_REVEAL_ACTIONS.has(activity.action)) {
			if (!activity.commandId || activity.viewId !== browserView.viewId || !activity.startObserved) {
				if (browserView.agentBrowserActive && !browserIsVisible(uiSessionId, browserPoppedOut)) setBrowserUnseen(uiSessionId, true);
				return;
			}
			const commands = revealedBrowserCommandsRef.current.commands;
			if (commands.has(activity.commandId)) return;
			commands.add(activity.commandId);
			// Bound deduplication memory while retaining recent overlapping commands.
			if (commands.size > 64) commands.delete(commands.values().next().value!);
			revealBrowserPanel();
			return;
		}
		if (!browserView.agentBrowserActive) return;
		// Passive activity only badges Browser, including an orchestrator's.
		if (browserOnly && !useUiStore.getState().inspectorSessions[uiSessionId]?.browserContentRevealed) {
			setBrowserContentRevealed(uiSessionId, true);
		}
		if (!browserIsVisible(uiSessionId, browserPoppedOut)) setBrowserUnseen(uiSessionId, true);
	}, [
		browserPoppedOut,
		browserView.agentBrowserActive,
		browserView.agentBrowserActivity,
		browserView.viewId,
		hasInspector,
		inspectorView,
		isInspectorOpen,
		uiSessionId,
		setBrowserUnseen,
		terminated,
		browserOnly,
		setBrowserContentRevealed,
		revealBrowserPanel,
	]);

	// Opening Browser consumes the pending activity indicator, including the
	// case where the inspector was collapsed while already parked on Browser.
	useEffect(() => {
		if (hasInspector && browserIsVisible(uiSessionId, browserPoppedOut)) {
			setBrowserUnseen(uiSessionId, false);
		}
	}, [browserPoppedOut, hasInspector, inspectorView, isInspectorOpen, uiSessionId, setBrowserUnseen]);

	const handleToggleInspector = useCallback(() => {
		if (browserOnly && inspectorView === "browser") setBrowserContentRevealed(uiSessionId, true);
		toggleInspector(uiSessionId);
	}, [browserOnly, inspectorView, uiSessionId, toggleInspector, setBrowserContentRevealed]);

	// Keyboard commands scoped to the session on screen. The main process matches
	// the chord (see main/app-shortcuts.ts), so these also work from xterm and the
	// native Browser view.
	useSessionShortcut("toggle-inspector", handleToggleInspector, hasInspector);
	useSessionMenuAvailable("toggle-inspector", hasInspector);
	useSessionMenuAvailable("new-shell-terminal", Boolean(session) && !isOrchestrator);
	useSessionShortcut(
		"toggle-diff",
		() => {
			if (browserOnly) return;
			const showingDiff =
				isInspectorOpen &&
				inspectorView === "files" &&
				(useUiStore.getState().inspectorSessions[uiSessionId]?.filesChangedOnly ?? true);
			if (showingDiff) setInspectorOpenForSession(uiSessionId, false);
			else prepareFilesInspector();
		},
		hasInspector,
	);
	useSessionShortcut(
		"toggle-terminal",
		() => {
			if (terminalTarget.kind === "shell") {
				selectSessionTerminal();
				focusAfterPaint("[aria-label='Message the agent']", paneRoot);
				return;
			}
			const shell = shellTerminals[shellTerminals.length - 1];
			if (shell) selectShellTerminal(shell.handleId);
			else if (!isOrchestrator) addShellTerminal();
			focusAfterPaint(".xterm-helper-textarea", paneRoot);
		},
		Boolean(session),
	);
	useSessionShortcut(
		"reopen-closed-tab",
		() => {
			const path = closedFilePathsRef.current[uiSessionId]?.pop();
			if (path) {const request=centerFileRequestsBySession[uiSessionId]?.[path];openCenterFile(request?.path ?? path, { ...request, editing:false, mode: "file" });}
		},
		Boolean(session),
	);
	useSessionShortcut(
		"copy-session-path",
		() => {
			if (!session || hostId) return;
			aoBridge.editorHandoff.copyWorkspacePath(sessionId).then(
				() => showGlobalToast(t("shortcut.sessionPathCopied")),
				(error: unknown) =>
					showGlobalToast(t("shortcut.sessionPathCopyFailed"), error instanceof Error ? error.message : undefined, "error"),
			);
		},
		Boolean(session),
	);
	useSessionShortcut("model-picker", () => openComposerModelPickerIn(paneRoot()), Boolean(session));
	useSessionShortcut("dictate", () => toggleComposerDictationIn(paneRoot()), Boolean(session));

	const inspectorMotionReadyRef = useRef<string | null>(null);
	const handleInspectorCloseAnimationComplete = useCallback(() => {
		setInspectorSettledClosed(true);
	}, []);
	useLayoutEffect(() => {
		if (!hasInspector) {
			setInspectorSettledClosed(true);
			stopTerminalLiveResize();
			return;
		}
		if (inspectorMotionReadyRef.current !== uiSessionId) {
			setInspectorSettledClosed(!isInspectorOpen);
			stopTerminalLiveResize();
			if (workspaceResizeTimerRef.current !== null) window.clearTimeout(workspaceResizeTimerRef.current);
			workspaceResizeTimerRef.current = null;
			sessionSplitRef.current?.removeAttribute("data-workspace-resizing");
			browserEntryWidthFloorRef.current = null;
		}
	}, [hasInspector, isInspectorOpen, uiSessionId, stopTerminalLiveResize]);
	useEffect(() => {
		if (!hasInspector || inspectorMotionReadyRef.current !== uiSessionId) return;
		if (isInspectorOpen) {
			setInspectorSettledClosed(false);
			const groupWidth = sessionSplitRef.current?.clientWidth || window.innerWidth;
			const availableWidth = Math.max(0, groupWidth - INSPECTOR_SEPARATOR_RESERVE_PX);
			const targetInspectorWidth = Number.parseFloat(initialInspectorSize(sizing, availableWidth));
			startTerminalLiveResize(
				targetInspectorWidth <= INSPECTOR_COMPACT_MAX_PX ? "compact" : "expanded",
				topbarSecondaryLabelMode(Math.max(0, availableWidth - targetInspectorWidth)),
			);
			return;
		}
		const groupWidth = sessionSplitRef.current?.clientWidth || window.innerWidth;
		startTerminalLiveResize("expanded", topbarSecondaryLabelMode(groupWidth));
	}, [hasInspector, isInspectorOpen, uiSessionId, sizing, startTerminalLiveResize]);
	useEffect(() => {
		if (!hasInspector) {
			inspectorMotionReadyRef.current = null;
			return;
		}
		inspectorMotionReadyRef.current = uiSessionId;
		return () => {
			inspectorMotionReadyRef.current = null;
		};
	}, [hasInspector, uiSessionId]);
	if (!session && (hostId ? !remoteSessionQuery.isLoading : !workspaceQuery.isLoading && !workspaceSessionQuery.isLoading)) {
		const remoteError = hostId ? t(remoteCode === "BAD_PASSWORD" ? "remote.hostUnauthorized"
			: remoteCode === "HOST_API_INCOMPATIBLE" ? "remote.hostIncompatible"
			: hostUnreachable
				? "remote.hostOffline" : remoteSessionQuery.isError ? "remote.loadSessionFailed" : "session.notFound") : undefined;
		return (
			<div className="flex h-full min-h-0 flex-col bg-background" data-testid="session-missing">
				<PageTopbar />
				<div className="grid min-h-0 flex-1 place-items-center p-6 text-center font-mono text-xs text-passive" role={remoteError ? "alert" : undefined}>
					{remoteError ?? t("session.notFound")}
				</div>
			</div>
		);
	}

	return (
		<div className="relative flex h-full min-h-0 flex-col bg-background text-foreground" data-testid="session-detail">
			{!hostId && session?.mode !== "chat" && sessionAgentExited(session) && autoResume.variables === sessionId && autoResume.isError ? (
				<p className="px-4 py-2 text-xs text-error" role="alert">
					{apiErrorMessage(autoResume.error)}
				</p>
			) : null}
			<div
				className="session-split relative flex min-h-0 flex-1 overflow-hidden"
				data-testid="panel-group"
				data-workspace-mode={sizing.mode}
				// Panes side by side are each a session workspace; the id names the routed one alone.
				id={pane ? undefined : SESSION_WORKSPACE_ID}
				ref={sessionSplitRef}
				style={
					{
						"--session-inspector-max-width": inspectorMaxWidthCss(
							sizing.maxPercent,
							sizing.chatMinWidth,
						),
						"--session-inspector-motion-duration": `${INSPECTOR_SPRING_MS}ms`,
						"--session-inspector-motion-easing": INSPECTOR_SPRING_EASING,
					} as CSSProperties
				}
			>
				<div
					className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
					data-panel=""
					id={pane ? undefined : "terminal"}
				>
					<div className="relative flex h-full min-h-0 flex-col" onClickCapture={controlRoomCovers ? bringWorkspaceForwardOnTabClick : undefined} ref={centerColumnRef}>
						<SessionTopbarHost
							className="relative z-chrome flex h-toolbar w-full shrink-0 overflow-hidden"
							data-testid="session-topbar-host"
						/>
						{/* The orchestrator's control room: tabs, project numbers and plan above its session. */}
						{controlRoom && session ? <OrchestratorControlBar orchestrator={session} /> : null}
						<div
							className="relative min-h-0 flex-1"
							data-split-group={shownGroup?.id}
							data-testid="center-split-area"
							ref={splitScreenRef}
							style={shownLayout?.vars as CSSProperties | undefined}
						>
							{/* The committed mode owns the agent surface. Auxiliary shell and
							    reviewer targets remain terminal surfaces in either mode. */}
							<SplitCloseFocusedContext.Provider value={shownGroup ? closeFocusedPane : undefined}>
							<SplitHiddenTabKeysContext.Provider value={groupedKeySet}>
							<TabSplitMenuContext.Provider value={splitTabMenu}>
							<SessionTabAgentMenuContext.Provider value={sessionTabAgentMenu}>
							<div
								className={cn("min-h-0 min-w-0 overflow-hidden", (mainActiveFilePath || mainReviewerChatId || sessionPaneHidden || controlRoomCovers) && "invisible pointer-events-none")}
								data-split-pane={SESSION_TAB_KEY}
								inert={mainActiveFilePath || mainReviewerChatId || sessionPaneHidden || controlRoomCovers ? true : undefined}
								style={paneStyle(SESSION_TAB_KEY)}
							>
							{showChatSurface ? (
								<>
								<SessionChatSurface
									sideChatContainer={sideChatContainer}
									key={uiSessionId}
									assetBaseUrl={remoteBase}
									hostId={hostId}
									session={session}
									reviewerTerminal={reviewerTerminal}
									reviewerChat={reviewerChat}
									reviewerChatSelected={Boolean(mainReviewerChatId)}
									onOpenReviewerTerminal={selectReviewerTerminal}
									onOpenReviewerChat={(target) => selectReviewerChat(target.reviewId)}
									onSessionRenamed={refreshWorkspaces}
									reviewerTarget={
										routedTerminalTarget.kind === "reviewer" ? routedTerminalTarget : undefined
									}
									onSelectChat={selectSessionTerminal}
									shellTerminals={shellTerminals}
									shellTarget={
										routedTerminalTarget.kind === "shell" ? routedTerminalTarget : undefined
									}
									onSelectShellTerminal={selectShellTerminal}
									onCloseShellTerminal={closeShellTerminalByHandle}
									onRenameShellTerminal={renameShellTerminalByHandle}
									daemonReady={hostId ? !hostUnreachable : daemonStatus.state === "ready"}
									theme={theme}
									headerActions={sessionHeaderActions}
									sessionTabAction={sessionTabActions}
									sessionTabActionPinned={sessionTabActionPinned}
									tabStripAction={newShellTerminalAction}
									workspaceTabs={mainWorkspaceTabs}
									workspaceActiveTabKey={activeWorkspaceTabKey}
									workspaceFileActive={Boolean(mainActiveFilePath)}
									auxiliaryTabOrder={mainAuxiliaryTabOrder}
									onAuxiliaryTabOrderChange={setMainAuxiliaryTabOrder}
									controllerResumeError={autoResumeFailed ? apiErrorMessage(autoResume.error) : undefined}
									controllerResumeOpenElsewhere={autoResumeFailed && resumeOpenElsewhere(autoResume.error)}
									controllerTransitioning={interfaceUi.controllerTransitioning}
									accountMoving={Boolean(interfaceUi.accountMoveTarget)}
									accountMoveQueues={interfaceUi.accountMoveQueues}
									arriving={interfaceUi.optimisticTarget === "chat"}
									agentResuming={quietResume}
									newWorkDisabled={interfaceUi.newWorkDisabled}
									onConversationWorkChange={interfaceUi.onConversationWorkChange}
									interfaceSwitch={{ control: interfaceUi.switchControl, errorNotice: interfaceUi.switchErrorNotice }}
									onOpenShell={addShellTerminal}
									openingShell={openShellTerminal.isPending}
									shellError={
										openShellTerminal.error ? apiErrorMessage(openShellTerminal.error) : undefined
									}
									onOpenFiles={browserOnly ? undefined : handleOpenFiles}
									onOpenFile={handleOpenFile}
         onOpenFileAnnotation={(reference,resolution)=>{
          if(reference.sessionId!==sessionId || resolution.state==="unavailable")return;
          const path=resolution.path??reference.path;
          const source: NonNullable<FileOpenOptions["source"]> = reference.source.kind==="pull_request"
           ? {kind:"pull_request",number:reference.source.number!,url:reference.source.url??"",label:`PR #${reference.source.number}`,snapshot:reference.source.snapshot}
           : reference.source.kind==="artifact"
           ? {kind:"artifact",rawUrl:`${(hostId?baseUrlForHost(hostId):getApiBaseUrl())}/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-files/${path.split("/").map(encodeURIComponent).join("/")}?raw=true`}
           : {kind:"workspace"};
          openCenterFile(path,{source,previousPath:reference.previousPath,commitSha:reference.commitSha,scope:reference.scope as FileOpenOptions["scope"],mode:isFileViewCapture(reference)?"file":"diff",annotationRange:resolution.state==="changed" ? undefined : {...reference,line:resolution.line??reference.line,endLine:resolution.endLine??reference.endLine,lines:reference.lines.map(row=>({...row,oldNo:row.oldNo==null?null:row.oldNo+(resolution.oldLineOffset??0),newNo:row.newNo==null?null:row.newNo+(resolution.newLineOffset??0)})),requestKey:0}});
         }}
									onOpenLinkInBrowser={browserView.openLink}
								/>
								</>
							) : (
								<CenterPane
									hostId={hostId}
									agentInputDisabled={interfaceUi.agentInputDisabled}
									terminalBooting={interfaceUi.optimisticTarget === "tui"}
									terminalSwitchingLabel={accountSwitchingLabel}
									daemonReady={hostId ? Boolean(remoteBase) : daemonStatus.state === "ready"}
									onCloseShellTerminal={closeShellTerminalByHandle}
									onRenameShellTerminal={renameShellTerminalByHandle}
									onSelectSessionTerminal={selectSessionTerminal}
									onSelectReviewerTerminal={selectReviewerTerminal}
									onSelectReviewerChat={(target) => selectReviewerChat(target.reviewId)}
									onSelectShellTerminal={selectShellTerminal}
									reviewerTerminal={reviewerTerminal}
									reviewerChat={reviewerChat}
									reviewerChatSelected={Boolean(mainReviewerChatId)}
									session={session}
									shellTerminals={shellTerminals}
									terminalTarget={routedTerminalTarget}
									theme={theme}
									topbarActions={sessionHeaderActions}
									sessionTabAction={sessionTabActions}
									sessionTabActionPinned={sessionTabActionPinned}
									tabStripAction={newShellTerminalAction}
									workspaceTabs={mainWorkspaceTabs}
									workspaceActiveTabKey={activeWorkspaceTabKey}
									auxiliaryTabOrder={mainAuxiliaryTabOrder}
									onAuxiliaryTabOrderChange={setMainAuxiliaryTabOrder}
								/>
							)}
							</div>
							</SessionTabAgentMenuContext.Provider>
							</TabSplitMenuContext.Provider>
							</SplitHiddenTabKeysContext.Provider>
							</SplitCloseFocusedContext.Provider>
							{shownGroup
								? leafKeys(shownGroup.root)
									.filter((key) => key !== SESSION_TAB_KEY && !key.startsWith("file:") && !key.startsWith("reviewer-chat:"))
									.map((key) => {
										const target = paneTerminalTarget(key);
										return (
											<div
												className="min-h-0 min-w-0 overflow-hidden bg-background"
												data-split-pane={key}
												key={key}
												style={paneStyle(key)}
											>
												{target ? (
													hostId && !remoteBase ? null : (
														<SplitPaneTerminal
															createMux={hostId ? paneCreateMux : undefined}
															daemonReady={paneDaemonReady}
															focusRequested={selectedTabKey === key}
															session={session}
															target={target}
															theme={theme}
														/>
													)
												) : null}
											</div>
										);
									})
								: null}
							{retainedReviewerChatId && reviewerPaneKey ? (
								<div
									className={cn("min-h-0 min-w-0 overflow-hidden bg-background", !reviewerVisible && "invisible pointer-events-none [content-visibility:hidden]")}
									data-split-pane={reviewerInPane ? reviewerPaneKey : undefined}
									inert={!reviewerVisible ? true : undefined}
									key={`reviewer-chat:${retainedReviewerChatId}`}
									style={{ ...(reviewerInPane ? paneStyle(reviewerPaneKey) : FULL_PANE_STYLE), visibility: reviewerVisible ? undefined : "hidden" }}
								>
									{renderReviewerChat(retainedReviewerChatId)}
								</div>
							) : null}
							{fileTabs.openPaths.length > 0 ? (
								<div className="pointer-events-none absolute inset-0">
										<>
											{fileTabs.openPaths.map((fileKey) => {
												const request = centerFileRequestsBySession[uiSessionId]?.[fileKey];
												const token = request ? `${uiSessionId}:${fileKey}:${request.key}` : "";
												// A file view stays mounted here and is only placed over its pane.
												const paneKey = `file:${fileKey}`;
												const inPane = Boolean(shownLayout?.leaves.has(paneKey));
												const visible = inPane || mainActiveFilePath === fileKey;
												return (
													<div
														key={fileKey}
														className={cn(visible ? "pointer-events-auto overflow-hidden" : "invisible pointer-events-none [content-visibility:hidden]")}
														data-split-pane={inPane ? paneKey : undefined}
														inert={!visible ? true : undefined}
														style={inPane ? paneStyle(paneKey) : FULL_PANE_STYLE}
													>
														<SessionFileWorkspace
															active={visible && !filesPoppedOut}
															fileKey={fileKey}
															hostId={hostId}
															source={request?.source} annotationRange={request?.annotationRange}
															previousPath={request?.previousPath}
															annotation={fileAnnotation}
															commitSha={request?.commitSha}
															initialEditing={Boolean(request?.editing && !consumedCenterEditingRequestsRef.current.has(token))}
															initialLine={request?.line != null && !consumedCenterLineRequestsRef.current.has(token) ? request.line : undefined}
															initialMode={request?.mode ?? "file"}
															initialRequestKey={request?.key ?? 0}
															onDirtyChange={setCenterFileDirty}
															onInitialEditingConsumed={markCenterFileEditingConsumed}
															onInitialLineConsumed={markCenterFileLineConsumed}
															path={request?.path ?? fileKey}
															sessionId={sessionId}
															split={filesSplit}
															scope={request?.scope}
														/>
													</div>
												);
											})}
										</>
								</div>
							) : null}
							{/* Panes other than the focused one rest under a light veil, so
							    the one taking keys stands out; the veil never takes the pointer.
							    The session's own chat or agent is never dimmed. */}
							{shownGroup && shownLayout
								? [...shownLayout.leaves.keys()].filter((key) => key !== SESSION_TAB_KEY).map((key) => (
									<div
										aria-hidden="true"
										className="pane-split-dim"
										data-dimmed={key === selectedTabKey ? undefined : ""}
										key={`dim:${key}`}
										style={paneStyle(key)}
									/>
								))
								: null}
							{shownGroup && shownLayout
								? shownLayout.dividers.map((divider) => (
									<SplitDivider
										divider={divider}
										key={`${shownGroup.id}:${divider.path}`}
										onResize={resizeSplit}
										screenRef={splitScreenRef}
									/>
								))
								: null}
							{interfaceUi.notice}
								{controlRoomCovers && session ? <ControlRoomBody orchestrator={session} projectKind={filesKind} /> : null}
						</div>
					</div>
				</div>
				{hasInspector ? (
					<SessionInspectorRail
						sessionKey={uiSessionId}
						isOpen={isInspectorOpen}
						onCloseAnimationComplete={handleInspectorCloseAnimationComplete}
						restoreMinWidth={
							sizing.mode === "browser" ? (browserEntryWidthFloorRef.current ?? undefined) : undefined
						}
						sizing={sizing}
						settledClosed={!isInspectorOpen && inspectorSettledClosed}
						splitRef={sessionSplitRef}
					>
						<SessionInspector
							sideChatView={sideChatsAvailable ? <div ref={setSideChatContainer} className="h-full min-h-0 flex-1" /> : undefined}
							hostId={hostId}
							orchestrator={browserOnly}
							browserAnnotationQueue={inspectorView === "browser" ? browserAnnotationQueue : undefined}
							browserPoppedOut={browserPoppedOut}
							filesView={
								inspectorView === "files" && session ? (
									<SessionFileExplorer
										hostId={hostId}
										onOpenFile={openCenterFile}
										onSplitChange={setFilesSplit}
										onToggleMaximized={handleToggleFilesPopOut}
										checkedOutBranch={session.branch}
										projectKind={filesKind}
										sessionId={session.id}
										split={filesSplit}
									/>
								) : null
							}
							isInspectorVisible={inspectorPanelVisible}
							artifactRequest={artifactRequestsBySession[uiSessionId] ?? null}
							onArtifactRequestConsumed={handleArtifactRequestConsumed}
							onOpenArtifact={handleOpenArtifact}
							onOpenFiles={browserOnly ? undefined : handleOpenFiles}
							onOpenReviewFile={handleOpenReviewFile}
							onOpenReviewerTerminal={selectReviewerTerminal}
							onOpenReviewerChat={selectReviewerChat}
							onWorkerMessageSent={showChatSurface || reviewerChatId ? selectSessionTerminal : undefined}
							onToggleBrowserPopOut={handleToggleBrowserPopOut}
							onViewChange={transitionInspectorView}
							view={inspectorView}
							browserView={hostId || inspectorView === "browser" ? browserView : undefined}
							session={session}
						/>
					</SessionInspectorRail>
				) : null}
			</div>
			{pane ? null : <PageTopbarTrailingAction>
				{hasInspector ? <Tooltip>
					<TooltipTrigger asChild>
						<Button type="button" size="icon-sm"
							aria-label={isInspectorOpen ? t("shell.closeInspector") : t("shell.openInspector")}
							aria-pressed={isInspectorOpen}
							onClick={() => {
								handleToggleInspector();
							}}
							style={noDragStyle}
							variant="quiet"
						>
							<span className="relative inline-flex">
								<PanelRight className="size-icon-md" aria-hidden="true" />
								{browserOnly && !isInspectorOpen && browserUnseen ? (
									<span
										aria-hidden="true"
										className="pointer-events-none absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary ring-2 ring-background"
										data-testid="orchestrator-browser-unseen-indicator"
									/>
								) : null}
							</span>
						</Button>
					</TooltipTrigger>
					<TooltipContent shortcut="toggle-inspector" side="bottom">
						{isInspectorOpen ? t("shell.closeInspector") : t("shell.openInspector")}
					</TooltipContent>
				</Tooltip> : null}
			</PageTopbarTrailingAction>}
			{interfaceUi.dialogs}
			{/* Maximized files wear the maximized browser's chrome: a backdrop, the
          filter pinned in the titlebar band where the browser's address bar
          sits, and an inset frame for the explorer. The explorer mounts once
          the band exists so the filter never renders inline first. */}
			{filesPoppedOut && session
				? createPortal(
						<SessionFilesPopOut onClose={() => handleToggleFilesPopOut(false)}>{(topbarHost) =>
							<FilesTopbarHostContext.Provider value={topbarHost}>
								{(
									<SessionFileExplorer
 onOpenFile={openCenterFile}
										hostId={hostId}
										isMaximized
										onSplitChange={setFilesSplit}
										onToggleMaximized={handleToggleFilesPopOut}
										checkedOutBranch={session.branch}
										projectKind={filesKind}
										sessionId={session.id}
										split={filesSplit}
									/>
								)}
							</FilesTopbarHostContext.Provider>
						}</SessionFilesPopOut>,
						document.body,
					)
				: null}
			{/* Maximized browser: a fixed overlay across the app workspace,
          portaled to <body> so it escapes the shell layout (covering the
          sidebar + topbar, not just the session area) and sits outside any
          `[data-panel]` column, so the native WebContentsView is not clamped
          and fills the window below any native titlebar overlay. */}
			{browserPopOutMounted && session
				? createPortal(
						<SessionBrowserPopOut onClose={() => handleToggleBrowserPopOut(false)} onTopbarHost={setBrowserPopoutTopbarHost} phase={browserPopOutPhase === "open" ? "open" : "mounting"}>
								{browserPoppedOut && browserPopoutTopbarHost ? <BrowserPanelView
									active
									annotationQueue={browserAnnotationQueue}
									browserView={browserView}
									onTogglePopOut={handleToggleBrowserPopOut}
									poppedOut
									session={session}
									topbarHost={browserPopoutTopbarHost}
								/> : null}
						</SessionBrowserPopOut>,
						document.body,
					)
				: null}
		</div>
	);
}

/** The key a terminal target's tab has in the strips and the split layout. */
function terminalTabKey(target: TerminalTarget): string {
	if (target.kind === "shell") return target.handleId;
	if (target.kind === "reviewer") return `reviewer:${target.handleId}`;
	return SESSION_TAB_KEY;
}

const EMPTY_TAB_GROUPS: TabGroup[] = [];
const PENDING_SHELL_KEY_PREFIX = "pending-shell:";
const FULL_PANE_STYLE: CSSProperties = { position: "absolute", left: 0, top: 0, width: "100%", height: "100%" };

type SplitDropState = {
	groups: TabGroup[];
	shownGroup: TabGroup | undefined;
	selectedTabKey: string;
	splittableKeys: ReadonlySet<string>;
	selectTab: (key: string) => void;
	updateGroups: (update: (current: TabGroup[]) => TabGroup[]) => void;
};

/**
 * Where a dragged tab would land. Over the screen: beside the pane under the
 * pointer, on the edge it points at (an ungrouped screen counts as one pane).
 * Over the strip: onto another tab to show both together, or off its group
 * to make it a tab of its own again.
 */
function resolveSplitDrop(
	state: SplitDropState,
	screen: HTMLElement | null,
	column: HTMLElement | null,
	key: string,
	x: number,
	y: number,
): PaneDropResolution | null {
	if (!screen) return null;
	// A plain box: a DOMRect's fields are prototype getters, so spreading one
	// (as halfOf does) would drop them.
	const bounds = screen.getBoundingClientRect();
	const rect: ClientRect = { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
	if (y < rect.top) return resolveStripDrop(state, column, rect, key, x, y);
	if (!containsPoint(rect, x, y)) return null;
	const shown = state.shownGroup;
	if (!shown) {
		const target = state.selectedTabKey;
		if (target === key || !state.splittableKeys.has(target)) return null;
		const edge = edgeAt(rect, x, y);
		if (!edge) return null;
		return {
			rect: halfOf(rect, edge),
			commit: () => {
				state.updateGroups((current) => splitBeside(current, target, key, edge));
				state.selectTab(key);
			},
		};
	}
	for (const [paneKey, box] of layoutBoxes(shown.root).leaves) {
		const paneRect = toClientRect(rect, box);
		if (!containsPoint(paneRect, x, y)) continue;
		if (paneKey === key) return null;
		const edge = edgeAt(paneRect, x, y);
		if (!edge) return null;
		return {
			rect: halfOf(paneRect, edge),
			commit: () => {
				state.updateGroups((current) => splitBeside(current, paneKey, key, edge));
				state.selectTab(key);
			},
		};
	}
	return null;
}

function resolveStripDrop(
	state: SplitDropState,
	column: HTMLElement | null,
	screen: ClientRect,
	key: string,
	x: number,
	y: number,
): PaneDropResolution | null {
	if (!column || !containsPoint(column.getBoundingClientRect(), x, y)) return null;
	let over: { key: string; rect: ClientRect } | undefined;
	column.querySelectorAll<HTMLElement>("[data-terminal-tab-key]").forEach((element) => {
		const box = element.getBoundingClientRect();
		if (!over && element.dataset.terminalTabKey && containsPoint(box, x, y)) {
			over = { key: element.dataset.terminalTabKey, rect: { left: box.left, top: box.top, width: box.width, height: box.height } };
		}
	});
	const sourceGroup = groupContaining(state.groups, key);
	const targetGroup = over?.key.startsWith(GROUP_KEY_PREFIX)
		? state.groups.find((group) => groupTabKey(group) === over?.key)
		: undefined;
	if (sourceGroup && targetGroup === sourceGroup) return null;
	if (sourceGroup && !over) {
		// Off its group: the tab stands alone again and the rest stays on screen.
		const remaining = leafKeys(sourceGroup.root).find((candidate) => candidate !== key);
		return {
			rect: screen,
			commit: () => {
				state.updateGroups((current) => withoutTab(current, key));
				if (remaining && state.selectedTabKey === key) state.selectTab(remaining);
			},
		};
	}
	if (!over || over.key === key) return null;
	if (targetGroup) {
		// Joining a group adds the tab as a new column beside its layout.
		return {
			rect: over.rect,
			commit: () => {
				state.updateGroups((current) =>
					placeInGroup(current, targetGroup, key, (root) => {
						const count = leafKeys(root).length;
						return { type: "split", dir: "row", ratio: count / (count + 1), a: root, b: { type: "leaf", key } };
					}),
				);
				state.selectTab(key);
			},
		};
	}
	const target = over.key;
	if (!state.splittableKeys.has(target)) return null;
	return {
		rect: over.rect,
		commit: () => {
			state.updateGroups((current) => [
				...withoutTab(current, key),
				{ id: newGroupId(), root: { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", key: target }, b: { type: "leaf", key } } },
			]);
			state.selectTab(key);
		},
	};
}
