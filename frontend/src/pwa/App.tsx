import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { standWaitingCount } from "../renderer/lib/stand-model";
import { AppBanner } from "./components/AppBanner";
import { FileViewer } from "./components/FileViewer";
import { MarkdownPrimer, preloadMarkdown } from "./components/MessageText";
import { LocalPageReady } from "./components/LocalPageReady";
import { TabBar, type Tab } from "./components/TabBar";
import { createApi } from "./lib/api";
import type { FileRef } from "./lib/files";
import { watchKeyboard } from "./lib/keyboard";
import { classifyLink, PC_ONLY_NOTE } from "./lib/links";
import { openLocalPage } from "./lib/local-page";
import { OpenerContext, type LinkScope, type Opener } from "./lib/open-context";
import { forgetPassword, readPassword, savePassword } from "./lib/password";
import { useStandBoard } from "./lib/autopilot";
import { SessionContext, useAppSession } from "./lib/session-context";
import { clearView, readView, writeView } from "./lib/view-state";
import { TabActiveContext } from "./lib/tab-active";
import { ChatView } from "./screens/ChatView";
import { ChatsScreen } from "./screens/ChatsScreen";
import { LoginScreen } from "./screens/LoginScreen";
import { StandScreen } from "./screens/StandScreen";
import { WorkersScreen } from "./screens/WorkersScreen";

/** Signed out: the password screen. Signed in: the three tabs. */
export function App() {
	const queryClient = useQueryClient();
	const [password, setPassword] = useState(() => readPassword());
	const [notice, setNotice] = useState<string>();

	const signOut = useCallback(
		(message?: string) => {
			forgetPassword();
			clearView();
			queryClient.clear();
			setPassword("");
			setNotice(message);
		},
		[queryClient],
	);

	const session = useMemo(
		() =>
			password
				? {
						api: createApi(password, { onUnauthorized: () => signOut("The password was changed on your PC. Enter the new one.") }),
						logout: () => signOut(),
					}
				: null,
		[password, signOut],
	);

	if (!session) {
		return (
			<LoginScreen
				notice={notice}
				onSignedIn={(typed) => {
					savePassword(typed);
					setNotice(undefined);
					setPassword(typed);
				}}
			/>
		);
	}
	return (
		<SessionContext.Provider value={session}>
			<Shell />
		</SessionContext.Provider>
	);
}

/** A full-screen view on top of the tabs. They stack: a chat, a file opened from it, another chat opened from that file. */
type Overlay = { id: number } & ({ kind: "chat"; sessionId: string; title?: string } | { kind: "file"; file: FileRef; title?: string });

function Shell() {
	// Where you were when the phone last slept: the tab and the chat that was open.
	const [saved] = useState(() => readView());
	const [tab, setTab] = useState<Tab>(saved.tab);
	const [overlays, setOverlays] = useState<Overlay[]>(() => (saved.chat ? [{ id: 0, kind: "chat", sessionId: saved.chat.sessionId, title: saved.chat.title }] : []));
	const [notice, setNotice] = useState<string>();
	const [readyPage, setReadyPage] = useState<string>();
	const { api } = useAppSession();
	const nextId = useRef(1);
	const { data } = useStandBoard();
	const waiting = data ? standWaitingCount(data) : 0;
	const queryClient = useQueryClient();
	// A tab is built the first time it is shown, and kept from then on.
	const [visited, setVisited] = useState<ReadonlySet<Tab>>(() => new Set<Tab>(["stand", saved.tab]));
	if (!visited.has(tab)) setVisited(new Set([...visited, tab]));

	// The reader of messages is fetched before the first chat, and the screen follows the keyboard.
	useEffect(() => {
		preloadMarkdown();
		return watchKeyboard();
	}, []);

	// A tab brought back to the front shows what it had, and quietly asks the PC for news.
	const shownTab = useRef(tab);
	useEffect(() => {
		if (shownTab.current === tab) return;
		shownTab.current = tab;
		const keys = tab === "stand" ? [["stand"], ["autopilot"]] : tab === "chats" ? [["orchestrators"], ["last-message"]] : [["workers"]];
		for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
	}, [tab, queryClient]);

	// The tab, and the chat on top, are kept on this phone so a page iOS threw away comes back to the same place.
	const topChat = [...overlays].reverse().find((overlay) => overlay.kind === "chat");
	const topChatId = topChat?.kind === "chat" ? topChat.sessionId : undefined;
	const topChatTitle = topChat?.kind === "chat" ? topChat.title : undefined;
	useEffect(() => {
		writeView({ tab, chat: topChatId ? { sessionId: topChatId, title: topChatTitle } : undefined });
	}, [tab, topChatId, topChatTitle]);

	const push = useCallback((overlay: DistributiveOmit<Overlay, "id">) => setOverlays((current) => [...current, { ...overlay, id: nextId.current++ } as Overlay]), []);
	const close = useCallback((id: number) => setOverlays((current) => current.filter((overlay) => overlay.id !== id)), []);
	const openChat = (id: string, title: string) => push({ kind: "chat", sessionId: id, title });

	useEffect(() => {
		if (!notice) return;
		const timer = window.setTimeout(() => setNotice(undefined), 4_000);
		return () => window.clearTimeout(timer);
	}, [notice]);

	const opener = useMemo<Opener>(
		() => ({
			openFile: (file, title) => push({ kind: "file", file, title }),
			openLink: (href: string, scope?: LinkScope) => {
				const target = classifyLink(href, scope?.lookup, scope?.baseDir);
				switch (target.kind) {
					case "external":
						window.open(target.url, "_blank", "noopener,noreferrer");
						break;
					case "pc-only":
						setNotice(PC_ONLY_NOTE);
						break;
					case "local-page":
						// Straight from the tap: the tab has to open before the PC is asked.
						void openLocalPage(api, target).then((outcome) => {
							if (outcome.kind === "ready") setReadyPage(outcome.url);
							else if (outcome.kind === "failed") setNotice(outcome.message);
						});
						break;
					case "session":
						push({ kind: "chat", sessionId: target.sessionId });
						break;
					case "artifact":
						push({ kind: "file", file: { source: "artifact", sessionId: target.sessionId, path: target.path } });
						break;
					case "file":
						if (scope?.sessionId) push({ kind: "file", file: { source: "workspace", sessionId: scope.sessionId, path: target.path, line: target.line } });
						else setNotice("Open this file from the chat it belongs to.");
						break;
					default:
						break;
				}
			},
		}),
		[push, api],
	);

	return (
		<OpenerContext.Provider value={opener}>
			<div className="pwa-app">
				<MarkdownPrimer />
				<main className="pwa-main">
					<TabPanel active={tab === "stand"} visited={visited.has("stand")}><StandScreen onOpenChat={openChat} /></TabPanel>
					<TabPanel active={tab === "chats"} visited={visited.has("chats")}><ChatsScreen onOpen={openChat} /></TabPanel>
					<TabPanel active={tab === "workers"} visited={visited.has("workers")}><WorkersScreen onOpenChat={openChat} /></TabPanel>
				</main>
				<AppBanner />
				<TabBar active={tab} onSelect={setTab} standBadge={waiting} />
				{overlays.map((overlay) =>
					overlay.kind === "chat" ? (
						<ChatView key={overlay.id} onClose={() => close(overlay.id)} sessionId={overlay.sessionId} title={overlay.title} />
					) : (
						<FileViewer file={overlay.file} key={overlay.id} onClose={() => close(overlay.id)} title={overlay.title} />
					),
				)}
				{readyPage ? <LocalPageReady onClose={() => setReadyPage(undefined)} url={readyPage} /> : null}
				{notice ? <p className="pwa-toast" role="status">{notice}</p> : null}
			</div>
		</OpenerContext.Provider>
	);
}

/** A tab that stays mounted while another is on show: its scroll position and its data are still there when it comes back. */
function TabPanel({ active, visited, children }: { active: boolean; visited: boolean; children: ReactNode }) {
	if (!visited) return null;
	return (
		<div aria-hidden={!active || undefined} className="pwa-tabpanel" data-active={active} inert={!active}>
			<TabActiveContext.Provider value={active}>{children}</TabActiveContext.Provider>
		</div>
	);
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
