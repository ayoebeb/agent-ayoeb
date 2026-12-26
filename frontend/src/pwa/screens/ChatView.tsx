import { memo, startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { attachmentName, IMAGE_ATTACHMENT_PATH, stagedAttachmentParts } from "../../renderer/components/chat/messageAttachments";
import { AutopilotCard, AutopilotChip, AutopilotStartSheet } from "../components/Autopilot";
import { ErrorNotice } from "../components/ErrorNotice";
import { FileImage } from "../components/FileImage";
import { Icon, Spinner } from "../components/Icon";
import { MessageText } from "../components/MessageText";
import { ApiError, describeError, describeSendFailure, type ConversationMessage } from "../lib/api";
import { isOpenRun, useAutopilotView } from "../lib/autopilot";
import { useBackToClose } from "../lib/back";
import { fitHeight, useChatScroll } from "../lib/chat-scroll";
import type { FileRef } from "../lib/files";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { usePanel } from "../lib/panel";
import { useConversation, useSendMessage, useSessionTitle } from "../lib/queries";
import { chatDraftKey, useDraft } from "../lib/drafts";
import { pickFile, type Picked } from "../lib/upload";
import { useWorkspaceLookup } from "../lib/use-file";

/** A finished run stays on a chat for a day, so its report can still be read. */
const REPORT_KEPT_MS = 24 * 60 * 60 * 1000;
/** The chat opens with this many of the newest messages; the older ones follow while the phone is idle. */
const FIRST_SHOWN = 10;
const MORE_SHOWN = 12;
const OPEN_SETTLE_MS = 600;
/** The message box grows with the text up to this height. */
const COMPOSE_MAX_PX = 140;

/** One chat, full screen: messages that refresh by themselves, Autonomous in the top bar, and a box to write in. */
export function ChatView({ sessionId, title, onClose }: { sessionId: string; title?: string; onClose: () => void }) {
	const panel = usePanel({ kind: "push", onClose });
	useBackToClose(true, panel.closeFromHistory);
	const conversation = useConversation(sessionId);
	const named = useSessionTitle(sessionId, title === undefined);
	const send = useSendMessage(sessionId);
	const lookup = useWorkspaceLookup(sessionId);
	const scope = useMemo(() => ({ sessionId, lookup }), [sessionId, lookup]);
	// What is typed is kept per chat as it is typed: Back, a swipe, closing the app or switching chats keep it. It goes once the message arrived.
	const { text: draft, change: setDraft, park: parkDraft, finish: finishDraft, restore: restoreDraft } = useDraft(chatDraftKey(sessionId));
	const [picked, setPicked] = useState<Picked[]>([]);
	const [pickError, setPickError] = useState<string>();
	const [sent, setSent] = useState<string[]>([]);
	const autopilot = useAutopilotView(sessionId);
	const [cardOpen, setCardOpen] = useState<boolean>();
	const [starting, setStarting] = useState(false);
	// The task being typed lives here, so closing the sheet after a failed start does not lose it.
	const [startTask, setStartTask] = useState("");
	const fileInput = useRef<HTMLInputElement>(null);
	const box = useRef<HTMLTextAreaElement>(null);
	const messages = useMemo(() => conversation.data?.messages ?? [], [conversation.data]);
	const busy = conversation.data?.controller === "busy" || messages.some((message) => message.streaming);
	const shownTitle = title ?? named.data ?? "Chat";

	const run = autopilot.data?.run;
	const runOpen = isOpenRun(run);
	const showCard = Boolean(run) && (runOpen || Date.now() - Date.parse(run?.endedAt ?? "") < REPORT_KEPT_MS);
	// A parked run asks for the person, so its card opens by itself; a running one stays a single line.
	const expanded = cardOpen ?? run?.state === "parked";

	// What was just sent shows at once, until the chat itself lists it.
	const known = new Set(messages.filter((message) => message.role === "user").map((message) => message.text.trim()));
	const waiting = sent.filter((text) => !known.has(text.trim()));

	// A long chat opens on its newest messages; the older ones are added above in idle time.
	const hiddenAtOpen = useRef<number | null>(null);
	if (hiddenAtOpen.current === null && messages.length > 0) hiddenAtOpen.current = Math.max(0, messages.length - FIRST_SHOWN);
	const [revealed, setRevealed] = useState(0);
	const hidden = Math.max(0, (hiddenAtOpen.current ?? 0) - revealed);
	const started = useRef(false);
	useEffect(() => {
		if (hidden <= 0) return;
		// The first slice waits until the chat has finished arriving on screen, so the opening is not what pays for the older messages.
		// Each slice is a transition: React draws it in small steps and gives way to a finger or a frame.
		const timer = window.setTimeout(
			() => {
				started.current = true;
				startTransition(() => setRevealed((count) => count + MORE_SHOWN));
			},
			started.current ? 0 : OPEN_SETTLE_MS,
		);
		return () => window.clearTimeout(timer);
	}, [hidden]);
	const shown = hidden > 0 ? messages.slice(hidden) : messages;

	// Messages that arrive while the chat is open settle in; the ones it opened with just are there.
	const openedAt = useRef<number | null>(null);
	if (openedAt.current === null && messages.length > 0) openedAt.current = messages.at(-1)?.sequence ?? 0;

	const last = messages.at(-1);
	const scroll = useChatScroll({ changeKey: `${messages.length}:${waiting.length}:${last?.text.length ?? 0}:${busy}`, prependKey: hidden });

	// The box grows with what is typed.
	useLayoutEffect(() => {
		if (box.current) fitHeight(box.current, COMPOSE_MAX_PX);
	}, [draft]);

	async function addFiles(files: FileList | null) {
		if (!files) return;
		setPickError(undefined);
		for (const file of [...files]) {
			try {
				const entry = await pickFile(file);
				setPicked((current) => [...current, entry]);
			} catch (failure) {
				setPickError(describeError(failure));
			}
		}
	}

	async function submit(event?: FormEvent) {
		event?.preventDefault();
		const text = draft.trim();
		if ((!text && picked.length === 0) || send.isPending) return;
		const attachments = picked;
		const shown = text || attachments.map((entry) => entry.name).join(", ");
		parkDraft();
		setPicked([]);
		setSent((current) => [...current, shown]);
		scroll.stick();
		try {
			await send.mutateAsync({ text, attachments });
			finishDraft(text);
		} catch {
			// The error shows below; the text and files go back into the box so nothing is lost.
			setSent((current) => current.filter((entry) => entry !== shown));
			restoreDraft(text);
			setPicked(attachments);
		}
	}

	return (
		<div aria-label={shownTitle} aria-modal="true" className="pwa-overlay pwa-push" ref={panel.panelRef as RefObject<HTMLDivElement>} role="dialog">
			<header className="pwa-nav">
				<button className="pwa-back" onClick={panel.close} type="button">
					<Icon name="back" size={28} />
					Back
				</button>
				<div className="pwa-nav-mid">
					<span className="pwa-nav-title">{shownTitle}</span>
				</div>
				<AutopilotChip onPress={() => (runOpen ? setCardOpen(!expanded) : setStarting(true))} view={autopilot.data} />
			</header>
			{showCard && autopilot.data ? <AutopilotCard expanded={expanded} onStart={() => setStarting(true)} onToggle={() => setCardOpen(!expanded)} sessionId={sessionId} view={autopilot.data} /> : null}
			<LinkScopeContext.Provider value={scope}>
				<div aria-live={hidden > 0 ? "off" : "polite"} className="pwa-messages" ref={scroll.scrollerRef} role="log">
					<div className="pwa-messages-inner" ref={scroll.contentRef}>
						{conversation.isError ? (
							conversation.error instanceof ApiError && conversation.error.status === 404 ? (
								<p className="pwa-error" role="alert">This chat is gone.</p>
							) : (
								<ErrorNotice error={conversation.error} onRetry={() => void conversation.refetch()} retrying={conversation.isFetching} />
							)
						) : null}
						{conversation.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
						{shown.map((message) => (
							<Bubble fresh={openedAt.current !== null && message.sequence > openedAt.current} key={message.id} message={message} sessionId={sessionId} />
						))}
						{waiting.map((text, index) => (
							<div className="pwa-msg pwa-msg-user pwa-msg-pending" key={`pending-${index}`}>
								<span className="pwa-plain">{text}</span>
							</div>
						))}
						{busy ? <p className="pwa-working"><Spinner />Working…</p> : null}
					</div>
				</div>
			</LinkScopeContext.Provider>
			{send.isError ? (
				<div className="pwa-notice" role="alert">
					<p>{describeSendFailure(send.error)}</p>
					<button className="pwa-button pwa-button-secondary" disabled={send.isPending} onClick={() => void submit()} type="button">
						Try again
					</button>
				</div>
			) : null}
			{pickError ? <p className="pwa-notice" role="alert">{pickError}</p> : null}
			{picked.length > 0 ? (
				<ul aria-label="Attached" className="pwa-picked">
					{picked.map((entry) => (
						<li key={entry.id}>
							{entry.previewUrl ? <img alt="" src={entry.previewUrl} /> : <span className="pwa-picked-file">{entry.name}</span>}
							<button aria-label={`Remove ${entry.name}`} onClick={() => setPicked((current) => current.filter((other) => other.id !== entry.id))} type="button">
								×
							</button>
						</li>
					))}
				</ul>
			) : null}
			<form className="pwa-compose" onSubmit={(event) => void submit(event)}>
				<input
					aria-label="Attach a photo or file"
					hidden
					multiple
					onChange={(event) => {
						void addFiles(event.target.files);
						event.target.value = "";
					}}
					ref={fileInput}
					type="file"
				/>
				<button aria-label="Attach" className="pwa-attach" onClick={() => fileInput.current?.click()} type="button">
					<Icon name="plus" size={24} />
				</button>
				<textarea aria-label="Message" onChange={(event) => setDraft(event.target.value)} placeholder="Message" ref={box} rows={1} value={draft} />
				{/* A press on Send must not take the focus from the box: the keyboard stays up for the next message. */}
				<button aria-busy={send.isPending} aria-label="Send" className="pwa-send" disabled={(!draft.trim() && picked.length === 0) || send.isPending} onMouseDown={(event) => event.preventDefault()} type="submit">
					{send.isPending ? <Spinner /> : <Icon name="up" size={24} />}
				</button>
			</form>
			{starting ? <AutopilotStartSheet onClose={() => setStarting(false)} onStarted={() => { setStartTask(""); setStarting(false); }} onTask={setStartTask} sessionId={sessionId} task={startTask} /> : null}
		</div>
	);
}

/** A message does not draw again unless it changed: a poll that brings one new message leaves the others alone. */
const Bubble = memo(function Bubble({ message, sessionId, fresh }: { message: ConversationMessage; sessionId: string; fresh: boolean }) {
	const opener = useOpener();
	if (!message.text.trim()) return null;
	// Files sent with a message are named in a block at its end; they show as pictures and chips instead.
	const { body, attachments } = stagedAttachmentParts(message.text);
	const refOf = (path: string): FileRef => ({ source: "workspace", sessionId, path });
	return (
		<div className={`pwa-msg ${message.role === "user" ? "pwa-msg-user" : "pwa-msg-assistant"}${fresh && message.role !== "user" ? " pwa-msg-new" : ""}`}>
			{body.trim() ? <MessageText text={body} /> : null}
			{attachments.length > 0 ? (
				<ul aria-label="Attachments" className="pwa-attachments">
					{attachments.map((path) => (
						<li key={path}>
							{IMAGE_ATTACHMENT_PATH.test(path) ? (
								<FileImage alt={attachmentName(path)} file={refOf(path)} onOpenFile={() => opener.openFile(refOf(path), attachmentName(path))} />
							) : (
								<button className="pwa-chip" onClick={() => opener.openFile(refOf(path), attachmentName(path))} type="button">
									{attachmentName(path)}
								</button>
							)}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
});
