import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MarkdownPrimer, preloadMarkdown } from "./components/MessageText";
import { Root } from "./components/Root";
import { TabBar } from "./components/TabBar";
import { ToastHost } from "./components/ToastHost";
import { UpdateBanner } from "./components/UpdateBanner";
import { createApi } from "./lib/api";
import { cardKey, type CardLink } from "./lib/card-link";
import { watchKeyboard } from "./lib/keyboard";
import { classifyLink, PC_ONLY_NOTE } from "./lib/links";
import { openLocalPage } from "./lib/local-page";
import { NavContext, PageContext, type Nav, type PageSlot, type PageSpec, type SheetSpec, type Tab } from "./lib/nav";
import { OpenerContext, type LinkScope, type Opener } from "./lib/open-context";
import { forgetPassword, readPassword, savePassword } from "./lib/password";
import { LOCAL } from "./lib/queries";
import { SessionContext, useAppSession } from "./lib/session-context";
import { showToast } from "./lib/toast";
import { watchBackground } from "./lib/undo-send";
import { useNotifications } from "./lib/use-notifications";
import { useVoorJou } from "./lib/use-voor-jou";
import { clearView, readView, writeView } from "./lib/view-state";
import { useAssistantSessionId } from "./lib/assistant";
import { Assistent } from "./screens/Assistent";
import { AssistentSheet } from "./screens/AssistentSheet";
import { Chats } from "./screens/Chats";
import { ChatPage } from "./screens/ChatPage";
import { DeckPage } from "./screens/DeckPage";
import { ConnectionSheet } from "./screens/ConnectionSheet";
import { FilePage } from "./screens/FilePage";
import { ItemPage } from "./screens/ItemPage";
import { MeldingenSheet } from "./screens/MeldingenSheet";
import { LocalPageSheet } from "./screens/LocalPageSheet";
import { LoginScreen } from "./screens/LoginScreen";
import { NewTaskSheet } from "./screens/NewTaskSheet";
import { ProjectPage } from "./screens/ProjectPage";
import { Projecten } from "./screens/Projecten";
import { UsagePage } from "./screens/UsagePage";
import { VoorJou } from "./screens/VoorJou";

/** Uitgelogd: het wachtwoordscherm. Ingelogd: de drie tabbladen. */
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
						api: createApi(password, { onUnauthorized: () => signOut("Het wachtwoord is op je pc veranderd. Vul het nieuwe in.") }),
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

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

function Shell() {
	// Waar je was toen de telefoon sliep: het tabblad en de chat die openstond.
	const [saved] = useState(() => readView());
	const [tab, setTab] = useState<Tab>(saved.tab);
	const [pages, setPages] = useState<PageSpec[]>(() => (saved.chat ? [{ id: 0, kind: "chat", sessionId: saved.chat.sessionId, title: saved.chat.title }] : []));
	const [sheet, setSheet] = useState<SheetSpec>();
	const [tops, setTops] = useState<Record<Tab, number>>({ voorjou: 0, chats: 0, assistent: 0, projecten: 0 });
	const [visited, setVisited] = useState<ReadonlySet<Tab>>(() => new Set<Tab>(["voorjou", saved.tab]));
	if (!visited.has(tab)) setVisited(new Set([...visited, tab]));
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const nextId = useRef(1);
	const baseRef = useRef<HTMLDivElement>(null);
	const els = useRef(new Map<number, HTMLElement>());
	const closers = useRef(new Map<number, () => void>());
	const { model, stand } = useVoorJou();
	// De chat van je assistent is het tabblad Assistent, nooit een gewone chatpagina met een ander invoervak.
	const assistantId = useAssistantSessionId();
	const assistantRef = useRef(assistantId);
	assistantRef.current = assistantId;

	useEffect(() => {
		preloadMarkdown();
		const stopKeyboard = watchKeyboard();
		const stopBackground = watchBackground();
		return () => {
			stopKeyboard();
			stopBackground();
		};
	}, []);

	// Een tabblad dat naar voren komt laat zien wat het had, en vraagt je pc rustig om nieuws.
	const shownTab = useRef(tab);
	useEffect(() => {
		if (shownTab.current === tab) return;
		shownTab.current = tab;
		const keys = tab === "voorjou" ? [["stand"], ["autopilot"]] : tab === "chats" ? [["orchestrators"], ["workers"], ["last-message"]] : tab === "assistent" ? [["assistant"], ["stand"]] : [["projects"], ["workers"], ["agent-accounts"]];
		for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
	}, [tab, queryClient]);

	// Het tabblad en de chat bovenop blijven op deze telefoon bewaard, zodat een door iOS weggegooide pagina terugkomt op dezelfde plek.
	const topChat = [...pages].reverse().find((page) => page.kind === "chat");
	const topChatId = topChat?.kind === "chat" && topChat.sessionId !== assistantId ? topChat.sessionId : undefined;
	const topChatTitle = topChat?.kind === "chat" ? topChat.title : undefined;
	// Een chatpagina van je assistent die van vóór de herstart is bewaard, wordt het tabblad.
	useEffect(() => {
		if (!assistantId || !pages.some((page) => page.kind === "chat" && page.sessionId === assistantId)) return;
		setPages((current) => current.filter((page) => !(page.kind === "chat" && page.sessionId === assistantId)));
		setTab("assistent");
	}, [assistantId, pages]);
	useEffect(() => {
		writeView({ tab, chat: topChatId ? { sessionId: topChatId, title: topChatTitle } : undefined });
	}, [tab, topChatId, topChatTitle]);

	const push = useCallback((page: DistributiveOmit<PageSpec, "id">) => setPages((current) => [...current, { ...page, id: nextId.current++ } as PageSpec]), []);
	const pagesRef = useRef(pages);
	pagesRef.current = pages;

	// Een melding die je aantikt opent precies die kaart. Is hij intussen beantwoord, dan sluit de kaart zichzelf weer.
	const openCard = useCallback((link: CardLink) => {
		const key = cardKey(link, LOCAL);
		setTab("voorjou");
		setPages((current) => {
			const top = current.at(-1);
			return top?.kind === "item" && top.key === key ? current : [...current, { id: nextId.current++, kind: "item", key }];
		});
	}, []);
	useNotifications({ open: openCard, count: model.waits.length, counted: stand.isSuccess });

	const nav = useMemo<Nav>(
		() => ({
			tab,
			setTab: (next) => {
				if (next === tab) setTops((current) => ({ ...current, [next]: current[next] + 1 }));
				setTab(next);
			},
			openChat: (sessionId, title, projectId) => {
				if (sessionId === assistantRef.current) {
					setPages([]);
					setTab("assistent");
					return;
				}
				const current = pagesRef.current;
				const below = current.at(-2);
				// "Naar de chat" vanaf een scherm dat uit die chat kwam, is gewoon terug.
				if (below?.kind === "chat" && below.sessionId === sessionId) return closers.current.get(current.at(-1)!.id)?.();
				push({ kind: "chat", sessionId, title, projectId });
			},
			openAssistant: () => {
				setPages([]);
				setTab("assistent");
			},
			openProject: (projectId) => push({ kind: "project", projectId }),
			openItem: (key) => push({ kind: "item", key }),
			openUsage: () => push({ kind: "usage" }),
			openDeck: () => push({ kind: "deck" }),
			openFile: (file, title) => push({ kind: "file", file, title }),
			openSheet: setSheet,
			back: () => {
				const top = pagesRef.current.at(-1);
				if (top) closers.current.get(top.id)?.();
			},
		}),
		[tab, push],
	);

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
						showToast(PC_ONLY_NOTE);
						break;
					case "local-page":
						// Meteen vanuit de tik: het tabblad moet openen voordat je pc iets te horen krijgt.
						void openLocalPage(api, target).then((outcome) => {
							if (outcome.kind === "ready") setSheet({ kind: "local-page", url: outcome.url });
							else if (outcome.kind === "failed") showToast(outcome.message, { tone: "error" });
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
						else showToast("Open dit bestand vanuit de chat waar het bij hoort.");
						break;
					default:
						break;
				}
			},
		}),
		[push, api],
	);

	const slots = useMemo(
		() =>
			pages.map((page, index): PageSlot => ({
				id: page.id,
				covered: index < pages.length - 1,
				underOf: () => (index === 0 ? baseRef.current : (els.current.get(pages[index - 1]!.id) ?? null)),
				remove: () => setPages((current) => current.filter((other) => other.id !== page.id)),
				close: () => closers.current.get(page.id)?.(),
				register: (close, el) => {
					if (close && el) {
						closers.current.set(page.id, close);
						els.current.set(page.id, el);
					} else {
						closers.current.delete(page.id);
						els.current.delete(page.id);
					}
				},
			})),
		[pages],
	);

	const newTask = () => setSheet({ kind: "new-task" });

	return (
		<NavContext.Provider value={nav}>
			<OpenerContext.Provider value={opener}>
				<div className="pwa-app" id="pwa-app">
					<MarkdownPrimer />
					<div className="pwa-base" inert={pages.length > 0 || undefined} ref={baseRef}>
						{visited.has("voorjou") ? (
							<Root active={tab === "voorjou"} onNew={newTask} title="Voor jou" top={tops.voorjou}>
								<VoorJou />
							</Root>
						) : null}
						{visited.has("chats") ? (
							<Root active={tab === "chats"} onNew={newTask} title="Chats" top={tops.chats}>
								<Chats />
							</Root>
						) : null}
						{visited.has("assistent") ? (
							<Root action={{ label: "Over je assistent", icon: "more", onClick: () => setSheet({ kind: "assistant" }) }} active={tab === "assistent"} fill onNew={newTask} title="Assistent" top={tops.assistent}>
								<Assistent />
							</Root>
						) : null}
						{visited.has("projecten") ? (
							<Root active={tab === "projecten"} onNew={newTask} title="Projecten" top={tops.projecten}>
								<Projecten />
							</Root>
						) : null}
						<TabBar active={tab} onSelect={nav.setTab} waiting={model.waits.length} />
					</div>
					<UpdateBanner />
					{pages.map((page, index) => (
						<PageContext.Provider key={page.id} value={slots[index]!}>
							<PageOf page={page} />
						</PageContext.Provider>
					))}
					<div id="pwa-layer" />
					{sheet?.kind === "new-task" ? <NewTaskSheet onClose={() => setSheet(undefined)} projectId={sheet.projectId} /> : null}
					{sheet?.kind === "connection" ? <ConnectionSheet onClose={() => setSheet(undefined)} /> : null}
					{sheet?.kind === "notifications" ? <MeldingenSheet onClose={() => setSheet(undefined)} /> : null}
					{sheet?.kind === "assistant" ? <AssistentSheet onClose={() => setSheet(undefined)} /> : null}
					{sheet?.kind === "local-page" ? <LocalPageSheet onClose={() => setSheet(undefined)} url={sheet.url} /> : null}
					<ToastHost />
				</div>
			</OpenerContext.Provider>
		</NavContext.Provider>
	);
}

function PageOf({ page }: { page: PageSpec }): ReactNode {
	switch (page.kind) {
		case "chat":
			return <ChatPage projectId={page.projectId} sessionId={page.sessionId} title={page.title} />;
		case "project":
			return <ProjectPage projectId={page.projectId} />;
		case "item":
			return <ItemPage itemKey={page.key} />;
		case "usage":
			return <UsagePage />;
		case "deck":
			return <DeckPage />;
		case "file":
			return <FilePage file={page.file} title={page.title} />;
	}
}
