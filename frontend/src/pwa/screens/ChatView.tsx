import { useEffect, useRef, useState, type FormEvent } from "react";
import { describeError, type ConversationMessage } from "../lib/api";
import { useBackToClose } from "../lib/back";
import { useConversation, useSendMessage } from "../lib/queries";

/** One chat, full screen: message bubbles that refresh by themselves, and a box to write in. */
export function ChatView({ sessionId, title, onClose }: { sessionId: string; title: string; onClose: () => void }) {
	useBackToClose(true, onClose);
	const conversation = useConversation(sessionId);
	const send = useSendMessage(sessionId);
	const [draft, setDraft] = useState("");
	const [sent, setSent] = useState<string[]>([]);
	const end = useRef<HTMLDivElement>(null);
	const messages = conversation.data?.messages ?? [];
	const busy = conversation.data?.controller === "busy" || messages.some((message) => message.streaming);

	// What was just sent shows at once, until the chat itself lists it.
	const known = new Set(messages.filter((message) => message.role === "user").map((message) => message.text.trim()));
	const waiting = sent.filter((text) => !known.has(text.trim()));

	useEffect(() => {
		end.current?.scrollIntoView?.({ block: "end" });
	}, [messages.length, waiting.length, messages.at(-1)?.text.length]);

	async function submit(event: FormEvent) {
		event.preventDefault();
		const text = draft.trim();
		if (!text || send.isPending) return;
		setDraft("");
		setSent((current) => [...current, text]);
		try {
			await send.mutateAsync(text);
		} catch {
			// The error shows below; the text goes back into the box so nothing is lost.
			setSent((current) => current.filter((entry) => entry !== text));
			setDraft(text);
		}
	}

	return (
		<div aria-label={title} aria-modal="true" className="pwa-overlay" role="dialog">
			<header className="pwa-overlay-header">
				<button className="pwa-back" onClick={onClose} type="button">
					‹ Back
				</button>
				<span className="pwa-overlay-title">{title}</span>
			</header>
			<div aria-live="polite" className="pwa-messages" role="log">
				{conversation.isError ? <p className="pwa-error" role="alert">{describeError(conversation.error)}</p> : null}
				{conversation.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
				{messages.map((message) => (
					<Bubble key={message.id} message={message} />
				))}
				{waiting.map((text, index) => (
					<div className="pwa-bubble pwa-bubble-user pwa-bubble-pending" key={`pending-${index}`}>
						{text}
					</div>
				))}
				{busy ? <p className="pwa-muted pwa-typing">Working…</p> : null}
				<div ref={end} />
			</div>
			{send.isError ? <p className="pwa-error pwa-pad" role="alert">{describeError(send.error)}</p> : null}
			<form className="pwa-compose" onSubmit={(event) => void submit(event)}>
				<textarea aria-label="Message" onChange={(event) => setDraft(event.target.value)} placeholder="Message" rows={1} value={draft} />
				<button className="pwa-button pwa-button-primary" disabled={!draft.trim() || send.isPending} type="submit">
					Send
				</button>
			</form>
		</div>
	);
}

function Bubble({ message }: { message: ConversationMessage }) {
	if (!message.text.trim()) return null;
	return <div className={`pwa-bubble ${message.role === "user" ? "pwa-bubble-user" : "pwa-bubble-assistant"}`}>{message.text}</div>;
}
