import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { standWaitingCount } from "../renderer/lib/stand-model";
import { FileViewer } from "./components/FileViewer";
import { LocalPageReady } from "./components/LocalPageReady";
import { TabBar, type Tab } from "./components/TabBar";
import { createApi } from "./lib/api";
import type { FileRef } from "./lib/files";
import { classifyLink, PC_ONLY_NOTE } from "./lib/links";
import { openLocalPage } from "./lib/local-page";
import { OpenerContext, type LinkScope, type Opener } from "./lib/open-context";
import { forgetPassword, readPassword, savePassword } from "./lib/password";
import { useStandBoard } from "./lib/autopilot";
import { SessionContext, useAppSession } from "./lib/session-context";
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
	const [tab, setTab] = useState<Tab>("stand");
	const [overlays, setOverlays] = useState<Overlay[]>([]);
	const [notice, setNotice] = useState<string>();
	const [readyPage, setReadyPage] = useState<string>();
	const { api } = useAppSession();
	const nextId = useRef(1);
	const { data } = useStandBoard();
	const waiting = data ? standWaitingCount(data) : 0;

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
				<main className="pwa-main">
					{tab === "stand" ? <StandScreen onOpenChat={openChat} /> : null}
					{tab === "chats" ? <ChatsScreen onOpen={openChat} /> : null}
					{tab === "workers" ? <WorkersScreen onOpenChat={openChat} /> : null}
				</main>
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

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
