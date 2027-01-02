import { Fragment, memo, startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type ReactNode } from "react";
import { attachmentName, IMAGE_ATTACHMENT_PATH, visibleMessageParts } from "../../renderer/components/chat/messageAttachments";
import { ErrorNotice } from "./ErrorNotice";
import { FileImage } from "./FileImage";
import { Icon, Spinner } from "./Icon";
import { MessageText } from "./MessageText";
import { Offline } from "./Offline";
import { PhotoPicker, Thumbs } from "./Photos";
import { ChatCard } from "./ChatCard";
import { ApiError, describeError, describeSendFailure, PlainError, type ConversationMessage } from "../lib/api";
import { CAPTURE_DRAFT_KEY, captureFailureLine, isStarting, MAX_CAPTURE_PHOTOS, MAX_CAPTURE_PHOTO_BYTES, startupTiming, useAssistantCapture } from "../lib/assistant";
import { fitHeight, useChatScroll } from "../lib/chat-scroll";
import { cardsForChat, LOOSE_CARDS_SHOWN } from "../lib/chat-cards";
import { chatDraftKey, useDraft } from "../lib/drafts";
import type { FileRef } from "../lib/files";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { useConversation, useInterrupt, useSendMessage } from "../lib/queries";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { markSeen } from "../lib/seen";
import { showToast } from "../lib/toast";
import { usePickedFiles } from "../lib/photo-drafts";
import { pickFile } from "../lib/upload";
import { useWorkspaceLookup } from "../lib/use-file";
import { useVoorJou } from "../lib/use-voor-jou";

/** Een chat opent met de nieuwste berichten; de oudere komen erboven terwijl de telefoon niets anders doet. */
const FIRST_SHOWN = 12;
const MORE_SHOWN = 16;
const OPEN_SETTLE_MS = 600;
const COMPOSE_MAX_PX = 140;

export type ChatViewProps = {
	sessionId: string;
	/** Onder de melding dat je pc niet bereikbaar is, boven de berichten (de Autopilot-strook van een chat). */
	top?: ReactNode;
	/**
	 * De chat van je assistent: wat je schrijft gaat langs de route van "Iets doorgeven" (dezelfde nummer bij een nieuwe poging,
	 * je tekst blijft staan als je pc niet bereikbaar is) en alleen foto's kunnen mee.
	 */
	assistant?: boolean;
	/** Wat er staat zolang er nog geen bericht is. Krijgt wat een voorbeeld mag doen: tekst in het invoervak zetten, of de fotokiezer openen. */
	empty?: (actions: { fill: (text: string) => void; pickPhoto: () => void }) => ReactNode;
};

/**
 * De chat zelf: berichten die vanzelf verversen, de kaarten die erbij horen, foto's en bestanden, en het invoervak.
 * Een schermvullende chat (ChatPage) en het tabblad Assistent gebruiken dezelfde.
 */
export function ChatView({ sessionId, top, assistant = false, empty }: ChatViewProps) {
	const conversation = useConversation(sessionId);
	const send = useSendMessage(sessionId);
	const capture = useAssistantCapture();
	const interrupt = useInterrupt(sessionId);
	const { online } = useReach();
	// De chat van je assistent heeft geen bestanden om te laten zien: daar vraagt de telefoon er ook niet naar.
	const lookup = useWorkspaceLookup(assistant ? undefined : sessionId);
	const scope = useMemo(() => ({ sessionId, lookup }), [sessionId, lookup]);
	// Wat je typt blijft per chat bewaard: terug, een veeg, de app sluiten of een andere chat laten het staan. Pas als het bericht aankwam gaat het weg.
	const draftKey = assistant ? CAPTURE_DRAFT_KEY : chatDraftKey(sessionId);
	const { text: draft, change: setDraft, park: parkDraft, finish: finishDraft, restore: restoreDraft } = useDraft(draftKey);
	// De foto's die je koos horen bij het concept en blijven ook na een herstart van de app.
	const { picked, set: setPicked, park: parkPicked, finish: finishPicked, restore: restorePicked } = usePickedFiles(draftKey);
	const [starting, setStarting] = useState(false);
	const unmounted = useRef(false);
	useEffect(() => {
		unmounted.current = false;
		return () => {
			unmounted.current = true;
		};
	}, []);
	const pickerOpen = useRef<(() => void) | null>(null);
	const [pickError, setPickError] = useState<string>();
	const [sent, setSent] = useState<string[]>([]);
	const box = useRef<HTMLTextAreaElement>(null);
	const messages = useMemo(() => conversation.data?.messages ?? [], [conversation.data]);
	const busy = conversation.data?.controller === "busy" || messages.some((message) => message.streaming);
	const gone = conversation.error instanceof ApiError && conversation.error.status === 404;
	const sender = assistant ? capture : send;

	// Wat net is verstuurd staat er meteen, tot de chat het zelf toont. Wat je assistent ontvangt heeft een omhulsel; dat telt niet mee.
	const known = new Set(messages.filter((message) => message.role === "user").map((message) => visibleMessageParts(message.text).body.trim()));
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

	// Kaarten die op jou wachten en bij deze chat horen. Knoppen staan alleen onder het bericht waar de kaart bij hoort; de rest is een kaart zonder knoppen.
	const { model } = useVoorJou();
	const cards = cardsForChat(model.waits, sessionId, shown);
	const anchored = new Map<string, typeof cards>();
	for (const card of cards) if (card.anchorId) anchored.set(card.anchorId, [...(anchored.get(card.anchorId) ?? []), card]);
	const loose = cards.filter((card) => !card.anchorId);

	const last = messages.at(-1);
	const scroll = useChatScroll({ changeKey: `${messages.length}:${waiting.length}:${cards.length}:${last?.text.length ?? 0}:${busy}`, prependKey: hidden });

	// Een chat die je open hebt is gelezen.
	const lastAt = last ? Date.parse(last.createdAt) : 0;
	useEffect(() => {
		if (lastAt) markSeen(sessionId, lastAt);
	}, [sessionId, lastAt]);

	// Het vak groeit met wat je typt.
	useLayoutEffect(() => {
		if (box.current) fitHeight(box.current, COMPOSE_MAX_PX);
	}, [draft]);

	async function addFiles(files: Iterable<File>) {
		setPickError(undefined);
		let count = picked.length;
		for (const file of files) {
			try {
				if (assistant) {
					if (!file.type.startsWith("image/")) throw new PlainError("Je assistent kan alleen foto's bekijken.");
					if (count >= MAX_CAPTURE_PHOTOS) throw new PlainError(`Je kunt maximaal ${MAX_CAPTURE_PHOTOS} foto's tegelijk meegeven.`);
				}
				const entry = await pickFile(file);
				if (assistant && entry.size > MAX_CAPTURE_PHOTO_BYTES) throw new PlainError(`Die foto is te groot. Kies een kleinere foto (tot ${MAX_CAPTURE_PHOTO_BYTES >> 20} MB).`);
				count += 1;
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
		if ((!text && picked.length === 0) || sender.isPending || starting) return;
		if (!online) {
			showToast(assistant ? `${NOT_REACHABLE} Je tekst blijft hier staan.` : NOT_REACHABLE, { tone: "error" });
			return;
		}
		const attachments = picked;
		const label = text || (assistant ? (attachments.length === 1 ? "Foto" : `${attachments.length} foto's`) : attachments.map((entry) => entry.name).join(", "));
		parkDraft();
		parkPicked();
		setSent((current) => [...current, label]);
		scroll.stick();
		try {
			if (assistant) await deliverCapture({ text, attachments: attachments.flatMap((entry) => (entry.kind === "image" ? [entry.image] : [])) });
			else await send.mutateAsync({ text, attachments });
			finishDraft(text);
			finishPicked();
			// De pc heeft het bericht en de chat is vernieuwd: die toont het zelf, dus het wachtende bericht kan weg.
			setSent((current) => current.filter((entry) => entry !== label));
		} catch {
			// De fout staat eronder; tekst en bestanden gaan terug in het vak, zodat niets verloren gaat.
			setSent((current) => current.filter((entry) => entry !== label));
			restoreDraft(text);
			restorePicked(attachments);
		}
	}

	/**
	 * Geeft iets door aan je assistent. Is zijn chat nog aan het starten (net aangezet), dan wacht het bericht en gaat het vanzelf
	 * weg zodra de chat klaar is, met hetzelfde nummer (de pc ziet het als dezelfde poging). Na een halve minuut is het een gewone fout.
	 */
	async function deliverCapture(payload: { text: string; attachments: { mimeType?: string; data: string }[] }) {
		const since = Date.now();
		try {
			for (;;) {
				try {
					return await capture.mutateAsync(payload);
				} catch (failure) {
					if (!isStarting(failure) || Date.now() - since >= startupTiming.waitMs || unmounted.current) throw failure;
					setStarting(true);
					await new Promise((resolve) => window.setTimeout(resolve, startupTiming.retryMs));
				}
			}
		} finally {
			setStarting(false);
		}
	}

	const canSend = (draft.trim().length > 0 || picked.length > 0) && !sender.isPending && !starting;
	const stopping = busy && !canSend;
	const fill = (text: string) => {
		setDraft(text);
		box.current?.focus();
	};
	const assistantStarting = assistant && (starting || (conversation.isError && isStarting(conversation.error)));

	return (
		<div className="pwa-chat">
			<Offline />
			{top}
			<LinkScopeContext.Provider value={scope}>
				<div aria-live={hidden > 0 ? "off" : "polite"} className="pwa-chat-log" ref={scroll.scrollerRef} role="log">
					<div className="pwa-ms" ref={scroll.contentRef}>
						{gone ? <p className="pwa-error" role="alert">Deze chat bestaat niet meer.</p> : null}
						{conversation.isError && !gone && !(assistant && isStarting(conversation.error)) ? <ErrorNotice error={conversation.error} onRetry={() => void conversation.refetch()} retrying={conversation.isFetching} /> : null}
						{conversation.isPending ? <p className="pwa-note">Laden…</p> : null}
						{conversation.isSuccess && messages.length === 0 && waiting.length === 0 ? (empty ? empty({ fill, pickPhoto: () => pickerOpen.current?.() }) : <p className="pwa-note">Nog geen berichten. Schrijf er eentje.</p>) : null}
						{shown.map((message) => (
							<Fragment key={message.id}>
								<Bubble fresh={openedAt.current !== null && message.sequence > openedAt.current} message={message} sessionId={sessionId} />
								{(anchored.get(message.id) ?? []).map((card) => (
									<ChatCard card={card} key={`${card.item.projectId}:${card.item.id}`} />
								))}
							</Fragment>
						))}
						{waiting.map((text, index) => (
							<div className="pwa-bu" data-me data-wait key={`wacht-${index}`}>
								{text}
							</div>
						))}
						{assistantStarting ? <p className="pwa-note"><Spinner /> Je assistent start op…</p> : null}
						{busy ? <p className="pwa-note"><Spinner /> Aan het werk…</p> : null}
						{loose.slice(0, LOOSE_CARDS_SHOWN).map((card) => (
							<ChatCard card={card} key={`${card.item.projectId}:${card.item.id}`} />
						))}
						{loose.length > LOOSE_CARDS_SHOWN ? <p className="pwa-note">En nog {loose.length - LOOSE_CARDS_SHOWN} bij Voor jou.</p> : null}
					</div>
				</div>
			</LinkScopeContext.Provider>
			{sender.isError && !starting ? (
				<p className="pwa-msg-err" role="alert">
					{assistant ? captureFailureLine(capture.error) : describeSendFailure(send.error)}{" "}
					<button className="pwa-more" disabled={sender.isPending} onClick={() => void submit()} type="button">Opnieuw</button>
				</p>
			) : null}
			{pickError ? <p className="pwa-msg-err" role="alert">{pickError}</p> : null}
			<form className="pwa-cw" onSubmit={(event) => void submit(event)}>
				{picked.length > 0 ? <Thumbs items={picked} onRemove={(id) => setPicked((current) => current.filter((entry) => entry.id !== id))} /> : null}
				<div className="pwa-cm">
					<PhotoPicker accept={assistant ? "image/*" : ""} openRef={pickerOpen} label={assistant ? "Foto maken of kiezen" : "Foto of bestand toevoegen"} onFiles={(files) => void addFiles(files)}>
						{(open) => (
							<button aria-label={assistant ? "Foto maken of kiezen" : "Foto of bestand toevoegen"} className="pwa-ib" onClick={open} type="button">
								<Icon name="camera" />
							</button>
						)}
					</PhotoPicker>
					<textarea aria-label="Bericht" onChange={(event) => setDraft(event.target.value)} onPaste={paste} placeholder={assistant ? "Vraag of vertel iets" : "Bericht"} ref={box} rows={1} value={draft} />
					{/* Een tik op Verstuur mag de focus niet van het vak halen: het toetsenbord blijft staan voor het volgende bericht. */}
					{stopping ? (
						<button aria-label="Stop" className="pwa-go" data-stop disabled={interrupt.isPending} onClick={() => interrupt.mutate(undefined, { onError: (failure) => showToast(describeError(failure), { tone: "error" }) })} type="button">
							<Icon name="stop" />
						</button>
					) : (
						<button aria-busy={sender.isPending || starting} aria-label="Verstuur" className="pwa-go" disabled={!canSend} onMouseDown={(event) => event.preventDefault()} type="submit">
							{sender.isPending || starting ? <Spinner /> : <Icon name="up" />}
						</button>
					)}
				</div>
			</form>
		</div>
	);
}

/** Een bericht tekent niet opnieuw tenzij het veranderde: een poll met één nieuw bericht laat de rest met rust. */
const Bubble = memo(function Bubble({ message, sessionId, fresh }: { message: ConversationMessage; sessionId: string; fresh: boolean }) {
	const opener = useOpener();
	if (!message.text.trim()) return null;
	// Bestanden bij een bericht staan in een blok aan het eind; ze tonen als foto's en bestandsrijen. Het omhulsel van "Iets doorgeven" is voor je assistent, niet voor jou.
	const { body, attachments } = visibleMessageParts(message.text);
	if (!body.trim() && attachments.length === 0) return null;
	const refOf = (path: string): FileRef => ({ source: "workspace", sessionId, path });
	const mine = message.role === "user";
	return (
		<>
			{body.trim() ? (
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
