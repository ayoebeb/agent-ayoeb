import { memo, startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { attachmentName, IMAGE_ATTACHMENT_PATH, stagedAttachmentParts } from "../../renderer/components/chat/messageAttachments";
import { AutopilotSheet, AutopilotStrip } from "../components/Autopilot";
import { ErrorNotice } from "../components/ErrorNotice";
import { FileImage } from "../components/FileImage";
import { Icon, Spinner } from "../components/Icon";
import { Mark } from "../components/Mark";
import { MessageText } from "../components/MessageText";
import { Offline } from "../components/Offline";
import { Page } from "../components/Page";
import { PhotoPicker, Thumbs } from "../components/Photos";
import { ApiError, describeError, describeSendFailure, type ConversationMessage } from "../lib/api";
import { useAnswering } from "../lib/answering";
import { isOpenRun, useAutopilotView } from "../lib/autopilot";
import { fitHeight, useChatScroll } from "../lib/chat-scroll";
import { chatDraftKey, useDraft } from "../lib/drafts";
import type { FileRef } from "../lib/files";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { useConversation, useInterrupt, useSendMessage, useSessionTitle } from "../lib/queries";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { markSeen } from "../lib/seen";
import { showToast } from "../lib/toast";
import { pickFile, type Picked } from "../lib/upload";
import { useWorkspaceLookup } from "../lib/use-file";
import { useVoorJou } from "../lib/use-voor-jou";

/** Een chat opent met de nieuwste berichten; de oudere komen erboven terwijl de telefoon niets anders doet. */
const FIRST_SHOWN = 12;
const MORE_SHOWN = 16;
const OPEN_SETTLE_MS = 600;
const COMPOSE_MAX_PX = 140;

/** Eén chat: berichten die vanzelf verversen, snelle antwoorden, foto's en bestanden, Autopilot en stoppen. */
export function ChatPage({ sessionId, title, projectId }: { sessionId: string; title?: string; projectId?: string }) {
	const conversation = useConversation(sessionId);
	const named = useSessionTitle(sessionId, title === undefined);
	const send = useSendMessage(sessionId);
	const interrupt = useInterrupt(sessionId);
	const { online } = useReach();
	const lookup = useWorkspaceLookup(sessionId);
	const scope = useMemo(() => ({ sessionId, lookup }), [sessionId, lookup]);
	// Wat je typt blijft per chat bewaard: terug, een veeg, de app sluiten of een andere chat laten het staan. Pas als het bericht aankwam gaat het weg.
	const { text: draft, change: setDraft, park: parkDraft, finish: finishDraft, restore: restoreDraft } = useDraft(chatDraftKey(sessionId));
	const [picked, setPicked] = useState<Picked[]>([]);
	const [pickError, setPickError] = useState<string>();
	const [sent, setSent] = useState<string[]>([]);
	const autopilot = useAutopilotView(sessionId);
	const [apOpen, setApOpen] = useState(false);
	const [apTask, setApTask] = useState("");
	const box = useRef<HTMLTextAreaElement>(null);
	const messages = useMemo(() => conversation.data?.messages ?? [], [conversation.data]);
	const busy = conversation.data?.controller === "busy" || messages.some((message) => message.streaming);
	const shownTitle = title ?? named.data ?? "Chat";
	const gone = conversation.error instanceof ApiError && conversation.error.status === 404;

	// Wat net is verstuurd staat er meteen, tot de chat het zelf toont.
	const known = new Set(messages.filter((message) => message.role === "user").map((message) => message.text.trim()));
	const waiting = sent.filter((text) => !known.has(text.trim()));

	// Een lange chat opent op de nieuwste berichten; de oudere worden in rustige momenten erboven gezet.
	const hiddenAtOpen = useRef<number | null>(null);
	if (hiddenAtOpen.current === null && messages.length > 0) hiddenAtOpen.current = Math.max(0, messages.length - FIRST_SHOWN);
	const [revealed, setRevealed] = useState(0);
	const hidden = Math.max(0, (hiddenAtOpen.current ?? 0) - revealed);
	const started = useRef(false);
	useEffect(() => {
		if (hidden <= 0) return;
		// De eerste portie wacht tot de chat in beeld is; elke portie is een overgang, zodat een vinger voorgaat.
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

	// Berichten die binnenkomen terwijl de chat open is komen zacht binnen; wat er bij het openen al was staat er gewoon.
	const openedAt = useRef<number | null>(null);
	if (openedAt.current === null && messages.length > 0) openedAt.current = messages.at(-1)?.sequence ?? 0;

	const last = messages.at(-1);
	const scroll = useChatScroll({ changeKey: `${messages.length}:${waiting.length}:${last?.text.length ?? 0}:${busy}`, prependKey: hidden });

	// Een chat die je open hebt is gelezen.
	const lastAt = last ? Date.parse(last.createdAt) : 0;
	useEffect(() => {
		if (lastAt) markSeen(sessionId, lastAt);
	}, [sessionId, lastAt]);

	// Het vak groeit met wat je typt.
	useLayoutEffect(() => {
		if (box.current) fitHeight(box.current, COMPOSE_MAX_PX);
	}, [draft]);

	// Snelle antwoorden: wat op jou wacht in deze chat, als knoppen onder het laatste bericht.
	const { model } = useVoorJou();
	const { ask } = useAnswering();
	const quick = model.waits.find((wait) => wait.type === "item" && wait.item.sessionId === sessionId && wait.item.options.length > 0);

	async function addFiles(files: Iterable<File>) {
		setPickError(undefined);
		for (const file of files) {
			try {
				const entry = await pickFile(file);
				setPicked((current) => [...current, entry]);
			} catch (failure) {
				setPickError(describeError(failure));
			}
		}
	}

	function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
		const images = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
		if (images.length === 0) return;
		event.preventDefault();
		void addFiles(images);
	}

	async function submit(event?: FormEvent) {
		event?.preventDefault();
		const text = draft.trim();
		if ((!text && picked.length === 0) || send.isPending) return;
		if (!online) {
			showToast(NOT_REACHABLE, { tone: "error" });
			return;
		}
		const attachments = picked;
		const label = text || attachments.map((entry) => entry.name).join(", ");
		parkDraft();
		setPicked([]);
		setSent((current) => [...current, label]);
		scroll.stick();
		try {
			await send.mutateAsync({ text, attachments });
			finishDraft(text);
		} catch {
			// De fout staat eronder; tekst en bestanden gaan terug in het vak, zodat niets verloren gaat.
			setSent((current) => current.filter((entry) => entry !== label));
			restoreDraft(text);
			setPicked(attachments);
		}
	}

	const canSend = (draft.trim().length > 0 || picked.length > 0) && !send.isPending;
	const stopping = busy && !canSend;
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
			<div className="pwa-chat">
				<Offline />
				<AutopilotStrip onOpen={() => setApOpen(true)} view={autopilot.data} />
				<LinkScopeContext.Provider value={scope}>
					<div aria-live={hidden > 0 ? "off" : "polite"} className="pwa-chat-log" ref={scroll.scrollerRef} role="log">
						<div className="pwa-ms" ref={scroll.contentRef}>
							{gone ? <p className="pwa-error" role="alert">Deze chat bestaat niet meer.</p> : null}
							{conversation.isError && !gone ? <ErrorNotice error={conversation.error} onRetry={() => void conversation.refetch()} retrying={conversation.isFetching} /> : null}
							{conversation.isPending ? <p className="pwa-note">Laden…</p> : null}
							{conversation.isSuccess && messages.length === 0 ? <p className="pwa-note">Nog geen berichten. Schrijf er eentje.</p> : null}
							{shown.map((message) => (
								<Bubble fresh={openedAt.current !== null && message.sequence > openedAt.current} key={message.id} message={message} sessionId={sessionId} />
							))}
							{waiting.map((text, index) => (
								<div className="pwa-bu" data-me data-wait key={`wacht-${index}`}>
									{text}
								</div>
							))}
							{busy ? <p className="pwa-note"><Spinner /> Aan het werk…</p> : null}
							{quick && quick.type === "item" && !busy ? (
								<div aria-label="Snelle antwoorden" className="pwa-chips" role="group">
									{quick.item.options.map((option, index) => (
										<button className="pwa-chip" data-p={option.recommended || undefined} key={option.label} onClick={() => ask(quick.item, { kind: "option", option: index }, { label: option.label })} type="button">
											{option.label}
										</button>
									))}
								</div>
							) : null}
						</div>
					</div>
				</LinkScopeContext.Provider>
				{send.isError ? (
					<p className="pwa-msg-err" role="alert">
						{describeSendFailure(send.error)}{" "}
						<button className="pwa-more" disabled={send.isPending} onClick={() => void submit()} type="button">Opnieuw</button>
					</p>
				) : null}
				{pickError ? <p className="pwa-msg-err" role="alert">{pickError}</p> : null}
				<form className="pwa-cw" onSubmit={(event) => void submit(event)}>
					{picked.length > 0 ? <Thumbs items={picked} onRemove={(id) => setPicked((current) => current.filter((entry) => entry.id !== id))} /> : null}
					<div className="pwa-cm">
						<PhotoPicker accept="" label="Foto of bestand toevoegen" onFiles={(files) => void addFiles(files)}>
							{(open) => (
								<button aria-label="Foto of bestand toevoegen" className="pwa-ib" onClick={open} type="button">
									<Icon name="camera" />
								</button>
							)}
						</PhotoPicker>
						<textarea aria-label="Bericht" onChange={(event) => setDraft(event.target.value)} onPaste={paste} placeholder="Bericht" ref={box} rows={1} value={draft} />
						{/* Een tik op Verstuur mag de focus niet van het vak halen: het toetsenbord blijft staan voor het volgende bericht. */}
						{stopping ? (
							<button aria-label="Stop" className="pwa-go" data-stop disabled={interrupt.isPending} onClick={() => interrupt.mutate(undefined, { onError: (failure) => showToast(describeError(failure), { tone: "error" }) })} type="button">
								<Icon name="stop" />
							</button>
						) : (
							<button aria-busy={send.isPending} aria-label="Verstuur" className="pwa-go" disabled={!canSend} onMouseDown={(event) => event.preventDefault()} type="submit">
								{send.isPending ? <Spinner /> : <Icon name="up" />}
							</button>
						)}
					</div>
				</form>
			</div>
			{apOpen ? <AutopilotSheet onClose={() => setApOpen(false)} onTask={setApTask} sessionId={sessionId} task={apTask} view={autopilot.data} /> : null}
		</Page>
	);
}

/** Een bericht tekent niet opnieuw tenzij het veranderde: een poll met één nieuw bericht laat de rest met rust. */
const Bubble = memo(function Bubble({ message, sessionId, fresh }: { message: ConversationMessage; sessionId: string; fresh: boolean }) {
	const opener = useOpener();
	if (!message.text.trim()) return null;
	// Bestanden bij een bericht staan in een blok aan het eind; ze tonen als foto's en bestandsrijen.
	const { body, attachments } = stagedAttachmentParts(message.text);
	const refOf = (path: string): FileRef => ({ source: "workspace", sessionId, path });
	const mine = message.role === "user";
	return (
		<>
			{body.trim() || attachments.length === 0 ? (
				<div className="pwa-bu" data-me={mine || undefined} data-new={(fresh && !mine) || undefined}>
					<MessageText text={body} />
				</div>
			) : null}
			{attachments.map((path) =>
				IMAGE_ATTACHMENT_PATH.test(path) ? (
					<div className="pwa-bu" data-bare data-me={mine || undefined} key={path}>
						<FileImage alt={attachmentName(path)} file={refOf(path)} onOpenFile={() => opener.openFile(refOf(path), attachmentName(path))} />
					</div>
				) : (
					<button className="pwa-fi" data-me={mine || undefined} key={path} onClick={() => opener.openFile(refOf(path), attachmentName(path))} type="button">
						<span className="pwa-fi-ic"><Icon name="file" /></span>
						<span className="pwa-fi-x">{attachmentName(path)}</span>
					</button>
				),
			)}
		</>
	);
});
