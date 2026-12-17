import { useTranslation } from "react-i18next";
import { MessageSquare } from "@/components/app-icons";
import { useOpenStandExplanation } from "../../hooks/useOpenStandExplanation";
import { useStandExplanation } from "../../hooks/useStandExplanation";
import { LOCAL_HOST } from "../../lib/hosts";
import type { StandItem } from "../../lib/stand";
import { ChatLinkProvider, ChatMarkdown } from "../chat/ChatMarkdown";
import { Button } from "../ui/button";

/** The orchestrator's answer behind a card, read in place. The chat stays one click away. */
export function StandExplanation({ item, onLinkOpen }: { item: StandItem; onLinkOpen: (link: string) => void }) {
	const { t } = useTranslation();
	const explanation = useStandExplanation(item);
	const openInChat = useOpenStandExplanation();
	return (
		<div className="flex w-full min-w-0 flex-col items-start gap-1" data-testid="stand-explanation">
			{explanation.status === "found" ? (
				<div className="max-h-[60vh] w-full min-w-0 select-text overflow-y-auto overscroll-contain rounded-md border border-border bg-background px-3 py-2 text-sm">
					<ChatLinkProvider
						onLinkOpen={onLinkOpen}
						onSessionLinkOpen={onLinkOpen}
						sessionId={item.sourceSessionId || item.sessionId}
						sessionLinkHostId={item.hostId === LOCAL_HOST ? undefined : item.hostId}
					>
						<ChatMarkdown text={explanation.text} />
					</ChatLinkProvider>
				</div>
			) : (
				<p className="text-caption text-passive" role="status">
					{t(explanation.status === "loading" ? "stand.explanationLoading" : "stand.explanationMissing")}
				</p>
			)}
			<Button className="h-auto px-0" onClick={() => openInChat(item)} size="xs" variant="link">
				<MessageSquare aria-hidden="true" className="shrink-0" />
				{t("stand.openInChat")}
			</Button>
		</div>
	);
}
