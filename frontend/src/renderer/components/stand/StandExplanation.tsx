import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquare } from "@/components/app-icons";
import { useOpenStandExplanation } from "../../hooks/useOpenStandExplanation";
import { useStandExplanation } from "../../hooks/useStandExplanation";
import { LOCAL_HOST } from "../../lib/hosts";
import type { StandItem } from "../../lib/stand";
import { cn } from "../../lib/utils";
import { ChatLinkProvider, ChatMarkdown } from "../chat/ChatMarkdown";
import { Button } from "../ui/button";

/** Eight lines of the explanation's line height, in rem: what shows before "Show more". */
const COLLAPSED_REM = 14;

/** Long text starts as its first lines, so opening a card never drops a wall of text on the reader. */
function Collapsible({ children }: { children: ReactNode }) {
	const { t } = useTranslation();
	const content = useRef<HTMLDivElement>(null);
	const [long, setLong] = useState(false);
	const [full, setFull] = useState(false);
	useLayoutEffect(() => {
		const node = content.current;
		if (!node) return;
		const measure = () => {
			const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
			setLong(node.scrollHeight > COLLAPSED_REM * rem + 1);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	return (
		<>
			<div
				className={cn("w-full min-w-0", full ? "max-h-[60vh] overflow-y-auto overscroll-contain" : "max-h-56 overflow-hidden")}
				data-testid="stand-explanation-text"
			>
				<div ref={content}>{children}</div>
			</div>
			{long ? (
				<Button aria-expanded={full} className="h-auto px-0" onClick={() => setFull(!full)} size="xs" variant="link">
					{t(full ? "shell.showLess" : "shell.showMore")}
				</Button>
			) : null}
		</>
	);
}

/**
 * The orchestrator's answer behind a card, read in place: first what the user has
 * to do, then the explanation. The chat stays one click away.
 */
export function StandExplanation({ item, action, onLinkOpen }: {
	item: StandItem;
	/** The card's own recommended action, with its button. Absent while the card asks something else. */
	action?: { text: string; button: ReactNode };
	onLinkOpen: (link: string) => void;
}) {
	const { t } = useTranslation();
	const explanation = useStandExplanation(item);
	const openInChat = useOpenStandExplanation();
	return (
		<div className="flex w-full min-w-0 flex-col items-start gap-2" data-testid="stand-explanation">
			{action ? (
				<div className="flex w-full min-w-0 flex-wrap items-center gap-2 rounded-md border border-accent bg-interactive-active px-3 py-2" data-testid="stand-next-action">
					<div className="min-w-0 flex-[999_1_10rem]">
						<p className="text-caption text-muted-foreground">{t("stand.whatToDo")}</p>
						<p className="break-words text-sm font-medium text-foreground">{action.text}</p>
					</div>
					{action.button}
				</div>
			) : null}
			{explanation.status === "found" ? (
				<div className="flex w-full min-w-0 select-text flex-col items-start gap-1 rounded-md border border-border bg-background px-3 py-2">
					<Collapsible>
					<ChatLinkProvider
						onLinkOpen={onLinkOpen}
						onSessionLinkOpen={onLinkOpen}
						sessionId={item.sourceSessionId || item.sessionId}
						sessionLinkHostId={item.hostId === LOCAL_HOST ? undefined : item.hostId}
					>
						<ChatMarkdown
							className="max-w-[70ch] leading-7 [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(p,ul,ol)]:my-3.5 [&_:is(p,li)]:leading-7 [&_li]:my-1 [&_ol]:list-decimal [&_ul]:list-disc"
							text={explanation.text}
						/>
					</ChatLinkProvider>
					</Collapsible>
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
