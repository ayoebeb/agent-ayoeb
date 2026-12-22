import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { standWaitingCount } from "../renderer/lib/stand-model";
import { TabBar, type Tab } from "./components/TabBar";
import { createApi } from "./lib/api";
import { forgetPassword, readPassword, savePassword } from "./lib/password";
import { useStand } from "./lib/queries";
import { SessionContext } from "./lib/session-context";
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

function Shell() {
	const [tab, setTab] = useState<Tab>("stand");
	const [chat, setChat] = useState<{ id: string; title: string }>();
	const stand = useStand();
	const waiting = stand.data ? standWaitingCount(stand.data) : 0;
	const openChat = (id: string, title: string) => setChat({ id, title });

	return (
		<div className="pwa-app">
			<main className="pwa-main">
				{tab === "stand" ? <StandScreen onOpenChat={openChat} /> : null}
				{tab === "chats" ? <ChatsScreen onOpen={openChat} /> : null}
				{tab === "workers" ? <WorkersScreen onOpenChat={openChat} /> : null}
			</main>
			<TabBar active={tab} onSelect={setTab} standBadge={waiting} />
			{chat ? <ChatView onClose={() => setChat(undefined)} sessionId={chat.id} title={chat.title} /> : null}
		</div>
	);
}
