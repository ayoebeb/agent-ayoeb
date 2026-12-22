import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { attachmentName, IMAGE_ATTACHMENT_PATH, stagedAttachmentParts } from "../../renderer/components/chat/messageAttachments";
import { FileImage } from "../components/FileImage";
import { MessageText } from "../components/MessageText";
import { ApiError, describeError, type ConversationMessage } from "../lib/api";
import { useBackToClose } from "../lib/back";
import type { FileRef } from "../lib/files";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { useConversation, useSendMessage, useSessionTitle } from "../lib/queries";
import { pickFile, type Picked } from "../lib/upload";
import { useWorkspaceLookup } from "../lib/use-file";

/** One chat, full screen: message bubbles that refresh by themselves, and a box to write in. */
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
	const end = useRef<HTMLDivElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const messages = conversation.data?.messages ?? [];
	const busy = conversation.data?.controller === "busy" || messages.some((message) => message.streaming);
	const shownTitle = title ?? named.data ?? "Chat";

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
			<header className="pwa-overlay-header">
				<button className="pwa-back" onClick={onClose} type="button">
					‹ Back
				</button>
				<span className="pwa-overlay-title">{shownTitle}</span>
			</header>
			<LinkScopeContext.Provider value={scope}>
				<div aria-live="polite" className="pwa-messages" role="log">
					{conversation.isError ? <p className="pwa-error" role="alert">{conversation.error instanceof ApiError && conversation.error.status === 404 ? "This chat is gone." : describeError(conversation.error)}</p> : null}
					{conversation.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
					{messages.map((message) => (
						<Bubble key={message.id} message={message} sessionId={sessionId} />
					))}
					{waiting.map((text, index) => (
						<div className="pwa-bubble pwa-bubble-user pwa-bubble-pending" key={`pending-${index}`}>
							<span className="pwa-plain">{text}</span>
						</div>
					))}
					{busy ? <p className="pwa-muted pwa-typing">Working…</p> : null}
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
					+
				</button>
				<textarea aria-label="Message" onChange={(event) => setDraft(event.target.value)} placeholder="Message" rows={1} value={draft} />
				<button className="pwa-button pwa-button-primary" disabled={(!draft.trim() && picked.length === 0) || send.isPending} type="submit">
					Send
				</button>
			</form>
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
		<div className={`pwa-bubble ${message.role === "user" ? "pwa-bubble-user" : "pwa-bubble-assistant"}`}>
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
