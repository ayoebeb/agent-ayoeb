import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { attachmentName, IMAGE_ATTACHMENT_PATH, stagedAttachmentParts } from "../../renderer/components/chat/messageAttachments";
import { AutopilotCard, AutopilotChip, AutopilotStartSheet } from "../components/Autopilot";
import { FileImage } from "../components/FileImage";
import { Icon, Spinner } from "../components/Icon";
import { MessageText } from "../components/MessageText";
import { ApiError, describeError, type ConversationMessage } from "../lib/api";
import { isOpenRun, useAutopilotView } from "../lib/autopilot";
import { useBackToClose } from "../lib/back";
import type { FileRef } from "../lib/files";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { useConversation, useSendMessage, useSessionTitle } from "../lib/queries";
import { pickFile, type Picked } from "../lib/upload";
import { useWorkspaceLookup } from "../lib/use-file";

/** A finished run stays on a chat for a day, so its report can still be read. */
const REPORT_KEPT_MS = 24 * 60 * 60 * 1000;

/** One chat, full screen: messages that refresh by themselves, Autonomous in the top bar, and a box to write in. */
export function ChatView({ sessionId, title, onClose }: { sessionId: string; title?: string; onClose: () => void }) {
	useBackToClose(true, onClose);
	const conversation = useConversation(sessionId);
	const named = useSessionTitle(sessionId, title === undefined);
	const send = useSendMessage(sessionId);
	const lookup = useWorkspaceLookup(sessionId);
	const scope = useMemo(() => ({ sessionId, lookup }), [sessionId, lookup]);
	const [draft, setDraft] = useState("");
	const [picked, setPicked] = useState<Picked[]>([]);
	const [pickError, setPickError] = useState<string>();
	const [sent, setSent] = useState<string[]>([]);
	const autopilot = useAutopilotView(sessionId);
	const [cardOpen, setCardOpen] = useState<boolean>();
	const [starting, setStarting] = useState(false);
	// The task being typed lives here, so closing the sheet after a failed start does not lose it.
	const [startTask, setStartTask] = useState("");
	const end = useRef<HTMLDivElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const messages = conversation.data?.messages ?? [];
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

	useEffect(() => {
		end.current?.scrollIntoView?.({ block: "end" });
	}, [messages.length, waiting.length, messages.at(-1)?.text.length]);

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

	async function submit(event: FormEvent) {
		event.preventDefault();
		const text = draft.trim();
		if ((!text && picked.length === 0) || send.isPending) return;
		const attachments = picked;
		const shown = text || attachments.map((entry) => entry.name).join(", ");
		setDraft("");
		setPicked([]);
		setSent((current) => [...current, shown]);
		try {
			await send.mutateAsync({ text, attachments });
		} catch {
			// The error shows below; the text and files go back into the box so nothing is lost.
			setSent((current) => current.filter((entry) => entry !== shown));
			setDraft(text);
			setPicked(attachments);
		}
	}

	return (
		<div aria-label={shownTitle} aria-modal="true" className="pwa-overlay" role="dialog">
			<header className="pwa-nav">
				<button className="pwa-back" onClick={onClose} type="button">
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
				<div aria-live="polite" className="pwa-messages" role="log">
					{conversation.isError ? <p className="pwa-error" role="alert">{conversation.error instanceof ApiError && conversation.error.status === 404 ? "This chat is gone." : describeError(conversation.error)}</p> : null}
					{conversation.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
					{messages.map((message) => (
						<Bubble key={message.id} message={message} sessionId={sessionId} />
					))}
					{waiting.map((text, index) => (
						<div className="pwa-msg pwa-msg-user pwa-msg-pending" key={`pending-${index}`}>
							<span className="pwa-plain">{text}</span>
						</div>
					))}
					{busy ? <p className="pwa-working"><Spinner />Working…</p> : null}
					<div ref={end} />
				</div>
			</LinkScopeContext.Provider>
			{send.isError ? <p className="pwa-error pwa-pad" role="alert">{describeError(send.error)}</p> : null}
			{pickError ? <p className="pwa-error pwa-pad" role="alert">{pickError}</p> : null}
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
				<textarea aria-label="Message" onChange={(event) => setDraft(event.target.value)} placeholder="Message" rows={1} value={draft} />
				<button aria-label="Send" className="pwa-send" disabled={(!draft.trim() && picked.length === 0) || send.isPending} type="submit">
					<Icon name="up" size={24} />
				</button>
			</form>
			{starting ? <AutopilotStartSheet onClose={() => setStarting(false)} onStarted={() => { setStartTask(""); setStarting(false); }} onTask={setStartTask} sessionId={sessionId} task={startTask} /> : null}
		</div>
	);
}

function Bubble({ message, sessionId }: { message: ConversationMessage; sessionId: string }) {
	const opener = useOpener();
	if (!message.text.trim()) return null;
	// Files sent with a message are named in a block at its end; they show as pictures and chips instead.
	const { body, attachments } = stagedAttachmentParts(message.text);
	const refOf = (path: string): FileRef => ({ source: "workspace", sessionId, path });
	return (
		<div className={`pwa-msg ${message.role === "user" ? "pwa-msg-user" : "pwa-msg-assistant"}`}>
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
}
