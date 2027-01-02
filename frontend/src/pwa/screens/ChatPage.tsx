import { useState } from "react";
import { AutopilotSheet, AutopilotStrip } from "../components/Autopilot";
import { ChatView } from "../components/ChatView";
import { Icon } from "../components/Icon";
import { Mark } from "../components/Mark";
import { Page } from "../components/Page";
import { isOpenRun, useAutopilotView } from "../lib/autopilot";
import { useConversation, useSessionTitle } from "../lib/queries";

/** Eén chat op een eigen scherm: de chat zelf (ChatView), met Autopilot en de titel van de chat erboven. */
export function ChatPage({ sessionId, title, projectId }: { sessionId: string; title?: string; projectId?: string }) {
	const conversation = useConversation(sessionId);
	const named = useSessionTitle(sessionId, title === undefined);
	const autopilot = useAutopilotView(sessionId);
	const [apOpen, setApOpen] = useState(false);
	const [apTask, setApTask] = useState("");
	const busy = conversation.data?.controller === "busy" || (conversation.data?.messages ?? []).some((message) => message.streaming);
	const shownTitle = title ?? named.data ?? "Chat";
	const run = autopilot.data?.run;

	return (
		<Page
			label={shownTitle}
			right={
				<button aria-label={isOpenRun(run) ? "Autopilot, loopt" : "Autopilot"} className="pwa-ib" onClick={() => setApOpen(true)} type="button">
					<Icon name="bolt" />
				</button>
			}
			scroll={false}
			who={
				<span className="pwa-hd-who">
					{projectId ? <Mark id={projectId} name={shownTitle} small /> : null}
					<span>
						<b>{shownTitle}</b>
						{busy ? <small>Werkt…</small> : null}
					</span>
				</span>
			}
		>
			<ChatView sessionId={sessionId} top={<AutopilotStrip onOpen={() => setApOpen(true)} view={autopilot.data} />} />
			{apOpen ? <AutopilotSheet onClose={() => setApOpen(false)} onTask={setApTask} sessionId={sessionId} task={apTask} view={autopilot.data} /> : null}
		</Page>
	);
}
