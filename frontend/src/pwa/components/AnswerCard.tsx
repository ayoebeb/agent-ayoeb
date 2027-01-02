import { useEffect, useMemo, useRef, useState } from "react";
import { isStandQuestion, standCategory, standItemKey, type StandAutoItem, type StandItem } from "../../renderer/lib/stand-model";
import { copyText } from "../lib/clipboard";
import { clearDraft, replyDraftKey, useDraft } from "../lib/drafts";
import { ASSISTANT_PROJECT_ID, autoLabel, autoTitle, firstLine, senderName } from "../lib/labels";
import { classifyLink, PC_ONLY_NOTE } from "../lib/links";
import { hasChat, isUsagePrompt } from "../lib/limit-prompts";
import { useNav } from "../lib/nav";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { useAnswering, type Answer } from "../lib/answering";
import { useStand } from "../lib/queries";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";
import { registerFailureLine, useSendFailure, type SendFailure } from "../lib/undo-send";
import { pasteImages, usePhotos } from "../lib/use-photos";
import { ago } from "../lib/time";
import { Icon } from "./Icon";
import { LimitSheet } from "./LimitSheet";
import { MailSummaries, useMailRows } from "./MailSummaries";
import { Mark } from "./Mark";
import { MessageText } from "./MessageText";
import { PhotoPicker, Thumbs } from "./Photos";
import { Sheet } from "./Sheet";
import type { PreparedImage } from "../lib/images";

/** Welke knop de grote is: de aanbevolen keuze, anders de eerste. */
export function primaryOption(item: StandItem): number {
	const recommended = item.options.findIndex((option) => option.recommended);
	return recommended >= 0 ? recommended : 0;
}

type Sheeted = { kind: "own" } | { kind: "sure"; answer: Answer; label: string; photos: PreparedImage[]; done?: () => void } | { kind: "limit" };

/**
 * Eén kaart van wat op jou wacht: het project, de vraag, de uitleg, de link, de antwoordknoppen met de
 * aanbevolen keuze als grote knop, "Zelf typen" en "Naar de chat". Een antwoord wacht 5 seconden met
 * "Ongedaan maken"; wat moeilijk terug te draaien is vraagt eerst "Weet je het zeker?".
 */
export function ItemCard({ item, now }: { item: StandItem; now: number }) {
	const nav = useNav();
	const opener = useOpener();
	const { ask, later, dismiss } = useAnswering();
	const [sheet, setSheet] = useState<Sheeted>();
	const after = useRef<(() => void) | undefined>(undefined);
	const [copied, setCopied] = useState(false);
	const scope = useMemo(() => ({ sessionId: item.sessionId || undefined }), [item.sessionId]);
	const link = classifyLink(item.link);
	const others = item.group === "others";
	const question = isStandQuestion(item) && item.options.length === 0;
	// The app's own cards (the morning card) have lines that open another card; a line
	// whose card is answered or gone disappears once the card is opened.
	const opensCards = item.options.some((option) => option.openItem);
	const allItems = useStand().data?.items;
	const waitingKeys = useMemo(
		() => new Set((allItems ?? []).filter((entry) => !entry.answeredAt || entry.unconfirmed).map((entry) => standItemKey(entry))),
		[allItems],
	);
	const shown = item.options.map((option) => !option.openItem || !opensCards || !allItems || waitingKeys.has(`${item.hostId}:${option.openProject}:${option.openItem}`));
	// De eigen kaarten van de app (ochtend, opruimen, post, assistent gestopt) hebben geen chat erachter.
	const own = item.sessionId === "system";
	// De mailkaart toont per mail een rij met de samenvatting; de regels uit de code staan er alleen als die er niet zijn.
	const mailRows = useMailRows(own && item.id === "mail-understood");
	const lessIndex = own ? item.options.findIndex((option) => option.label === "Minder hiervan") : -1;
	const recommended = item.options.findIndex((option) => option.recommended);
	const deckIndex = item.options.findIndex((option) => option.deck);
	// Op een eigen kaart is "Loop ze door" de ene blauwe knop; de regels hebben geen hoofdkleur.
	const plainIndex = item.options.findIndex((option, index) => !option.openItem && !option.deck && index !== lessIndex);
	const primary = own ? (deckIndex >= 0 ? deckIndex : plainIndex) : recommended >= 0 ? recommended : Math.max(shown.indexOf(true), 0);
	const quiet = standItemKey(item);
	const failure = useSendFailure(quiet);
	// De foto's blijven bewaard (ook als het blad dichtgaat of de kaart even weg is voor Ongedaan maken) tot het antwoord echt is verstuurd.
	const photos = usePhotos(`answer:${quiet}`);

	const closeSheet = () => {
		setSheet(undefined);
		const run = after.current;
		after.current = undefined;
		run?.();
	};

	/** Een antwoord: eerst "Weet je het zeker?" als de kaart dat vraagt, dan 5 seconden vasthouden. */
	function answer(value: Answer, label: string, shots: PreparedImage[] = [], done?: () => void) {
		if (item.confirm) setSheet({ kind: "sure", answer: value, label, photos: shots, done });
		else ask(item, value, { label, photos: shots, done });
	}

	return (
		<article className="pwa-gr pwa-card" data-card={quiet}>
			<div className="pwa-pj">
				<Mark id={item.projectId} name={senderName(item)} small />
				{senderName(item)}
				<time>{ago(item.updatedAt, now)}</time>
			</div>
			<h2>{item.title}</h2>
			{item.detail && mailRows.rows.length === 0 ? (
				<div className={own && item.id === "mail-understood" ? "pwa-card-d pwa-card-lines" : "pwa-card-d"}>
					<LinkScopeContext.Provider value={scope}>
						<MessageText text={item.detail} />
					</LinkScopeContext.Provider>
				</div>
			) : null}

			{own && item.id === "mail-understood" ? <MailSummaries {...mailRows} /> : null}

			{item.command ? (
				<div className="pwa-code-box">
					<pre>{item.command}</pre>
					<button className="pwa-ln" onClick={() => void copyText(item.command).then(setCopied)} type="button">
						<Icon name="copy" small />
						{copied ? "Gekopieerd" : "Kopieer opdracht"}
					</button>
				</div>
			) : null}

			{link.kind === "external" ? (
				<a className="pwa-ln" href={link.url} rel="noopener noreferrer" target="_blank">
					<Icon name="globe" small />
					Open de link
				</a>
			) : null}
			{link.kind === "session" || link.kind === "artifact" || link.kind === "local-page" ? (
				<button className="pwa-ln" onClick={() => opener.openLink(item.link, scope)} type="button">
					<Icon name={link.kind === "artifact" ? "file" : link.kind === "session" ? "chats" : "globe"} small />
					{link.kind === "session" ? "Open de chat" : link.kind === "artifact" ? "Open het bestand" : "Bekijk de pagina"}
				</button>
			) : null}
			{link.kind === "pc-only" ? <p className="pwa-small" style={{ marginTop: 10 }}>{PC_ONLY_NOTE}</p> : null}

			{failure ? <FailureLine failure={failure} itemKey={quiet} /> : null}

			{others ? null : (
				<div className="pwa-ops">
					{own ? item.options.map((option, index) => (shown[index] && option.openItem ? <ItemRow item={item} key={`row:${index}`} option={option} /> : null)) : null}
					{item.options.map((option, index) =>
						shown[index] && !(own && (option.openItem || index === lessIndex)) ? (
							<button
								className="pwa-bt"
								data-p={index === primary || undefined}
								key={`${index}:${option.label}`}
								onClick={() =>
									option.deck
										? nav.openDeck()
										: option.openItem
											? nav.openItem(`${item.hostId}:${option.openProject}:${option.openItem}`)
											: answer({ kind: "option", option: index }, option.label)
								}
								type="button"
							>
								{option.label}
							</button>
						) : null,
					)}
					{!own && item.options.length === 0 && question ? (
						<button className="pwa-bt" data-p onClick={() => setSheet({ kind: "own" })} type="button">
							Typ je antwoord
						</button>
					) : null}
					{!own && item.options.length === 0 && !question ? (
						<button className="pwa-bt" data-p onClick={() => answer({ kind: "done" }, "Gedaan")} type="button">
							{standCategory(item) === "info" ? "Gelezen" : "Gedaan"}
						</button>
					) : null}
				</div>
			)}

			<div className="pwa-alt">
				{others ? (
					<button onClick={() => void dismiss(item)} type="button">
						<Icon name="check" small />
						Weghalen
					</button>
				) : (
					<>
						{question || own ? null : (
							<button onClick={() => setSheet({ kind: "own" })} type="button">
								<Icon name="pencil" small />
								Zelf typen
							</button>
						)}
						<button onClick={() => void later(item)} type="button">
							<Icon name="clock" small />
							Later
						</button>
					</>
				)}
				{item.sessionId && !own ? (
						<button onClick={() => (item.projectId === ASSISTANT_PROJECT_ID ? nav.openAssistant() : nav.openChat(item.sessionId, item.projectName || undefined, item.projectId))} type="button">
						<Icon name="chats" small />
						Naar de chat
					</button>
				) : null}
			</div>
				{lessIndex >= 0 && shown[lessIndex] ? (
					<div className="pwa-alt">
						<button onClick={() => answer({ kind: "option", option: lessIndex }, item.options[lessIndex]!.label)} type="button">
							{item.options[lessIndex]!.label}
						</button>
					</div>
				) : null}

				{sheet?.kind === "own" ? (
				<OwnAnswerSheet
					item={item}
					onClose={closeSheet}
					onSend={(text) => {
						// Wat je typte en de foto's gaan pas weg als het antwoord echt is verstuurd, niet als je het blad sluit.
						after.current = () =>
							answer({ kind: "text", text: text || "(foto)" }, text || "foto", photos.photos, () => {
								clearDraft(replyDraftKey(quiet));
								photos.clear();
							});
					}}
					photos={photos}
				/>
			) : null}
			{sheet?.kind === "sure" ? (
				<SureSheet
					item={item}
					label={sheet.label}
					onClose={closeSheet}
					onYes={() => {
						after.current = () => ask(item, sheet.answer, { label: sheet.label, photos: sheet.photos, done: sheet.done });
					}}
				/>
			) : null}
		</article>
	);
}

/**
 * "Weet je het zeker?" bij wat moeilijk terug te draaien is. Eén vraag, ook voor Doorlopen: `onYes` zegt wat er na "Ja" gebeurt
 * (het blad is dan al dicht), `onClose` komt na elke sluiting.
 */
export function SureSheet({ item, label, onYes, onClose }: { item: StandItem; label: string; onYes: () => void; onClose: () => void }) {
	return (
		<Sheet label="Weet je het zeker?" onClose={onClose}>
			{(close) => (
				<>
					<h2>Weet je het zeker?</h2>
					<p className="pwa-card-d">{item.detail ? firstLine(item.detail) || item.title : item.title}</p>
					<div className="pwa-ops">
						<button
							className="pwa-bt"
							data-r
							onClick={() => {
								onYes();
								close();
							}}
							type="button"
						>
							{/^ja\b/i.test(label) ? label : `Ja, ${label.toLocaleLowerCase("nl-NL")}`}
						</button>
						<button className="pwa-bt" onClick={close} type="button">
							Nee, terug
						</button>
					</div>
				</>
			)}
		</Sheet>
	);
}

/** Dat het antwoord niet verstuurd is, bij de kaart zelf. Meldt zich aan zodat een melding weet of dit te zien is. */
export function FailureLine({ failure, itemKey }: { failure: SendFailure; itemKey: string }) {
	const line = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		const element = line.current;
		if (!element) return;
		let inView = true;
		const watcher = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => (inView = entries[entries.length - 1]?.isIntersecting ?? false));
		watcher?.observe(element);
		// Te zien: op het scherm, en niet onder een geopende pagina of in de wegkrimpende kopie (die zijn inert).
		const off = registerFailureLine(itemKey, () => inView && !element.closest("[inert]"));
		return () => {
			off();
			watcher?.disconnect();
		};
	}, [itemKey]);
	return (
		<p className="pwa-fail" ref={line} role="alert">
			<span>{failure.reason ?? `Versturen is niet gelukt: ${failure.label}.`}</span>
			{failure.reason ? null : <button onClick={failure.retry} type="button">Opnieuw</button>}
			<button aria-label="Sluit deze melding" onClick={failure.dismiss} type="button"><Icon name="close" small /></button>
		</p>
	);
}

/** Je eigen woorden als antwoord, met foto's. Wat je typt blijft bewaard tot het is verstuurd. */
function OwnAnswerSheet({ item, photos, onSend, onClose }: { item: StandItem; photos: ReturnType<typeof usePhotos>; onSend: (text: string) => void; onClose: () => void }) {
	const draft = useDraft(replyDraftKey(standItemKey(item)));
	const { online } = useReach();
	const box = useRef<HTMLTextAreaElement>(null);
	const empty = !draft.text.trim() && photos.photos.length === 0;
	return (
		<Sheet label="Jouw antwoord" onClose={onClose}>
			{(close) => (
				<>
					<h2>{item.title}</h2>
					<label htmlFor="pwa-own">Jouw antwoord</label>
					<textarea id="pwa-own" onChange={(event) => draft.change(event.target.value)} onPaste={(event) => pasteImages(event, photos.add)} placeholder="Typ wat je wilt" ref={box} value={draft.text} />
					<Thumbs items={photos.photos} onRemove={photos.remove} />
					<PhotoPicker onFiles={(files) => void photos.add(files)} />
					{photos.error ? <p className="pwa-msg-err" role="alert">{photos.error}</p> : null}
					<div className="pwa-ops">
						<button
							className="pwa-bt"
							data-p
							onClick={() => {
								if (empty) return box.current?.focus();
								// Is je pc niet bereikbaar, dan blijft het blad open met alles erin.
								if (!online) {
									showToast(NOT_REACHABLE, { tone: "error" });
									return;
								}
								onSend(draft.text.trim());
								close();
							}}
							type="button"
						>
							Verstuur
						</button>
					</div>
				</>
			)}
		</Sheet>
	);
}

/** Een wacht-op-jou van het systeem zelf (een vraag van een agent, een limiet, Autopilot): als kaart. */
export function AutoCard({ auto, now }: { auto: StandAutoItem; now: number }) {
	const nav = useNav();
	const [limit, setLimit] = useState(false);
	const usage = isUsagePrompt(auto);
	const chat = hasChat(auto);
	const detail = firstLine(auto.detail);
	return (
		<article className="pwa-gr pwa-card" data-card={auto.key}>
			<div className="pwa-pj">
				<Mark id={auto.projectId} name={senderName(auto)} small />
				{[senderName(auto), auto.who].filter(Boolean).join(", ")}
				<time>{ago(auto.since ?? undefined, now)}</time>
			</div>
			<h2>{autoTitle(auto)}</h2>
			<p className="pwa-card-d">{detail || autoLabel(auto)}</p>
			<div className="pwa-ops">
				{usage ? (
					<button className="pwa-bt" data-p onClick={() => setLimit(true)} type="button">
						Wissel van account of wacht
					</button>
				) : chat ? (
					<button className="pwa-bt" data-p onClick={() => nav.openChat(auto.sessionId, auto.projectName || undefined, auto.projectId)} type="button">
						Naar de chat
					</button>
				) : null}
			</div>
			{limit ? <LimitSheet item={auto} onClose={() => setLimit(false)} /> : null}
		</article>
	);
}

/** Een regel van een eigen kaart (de ochtendkaart): de titel, het project klein eronder, en een pijl naar die kaart. */
function ItemRow({ item, option }: { item: StandItem; option: StandItem["options"][number] }) {
	const nav = useNav();
	const at = option.label.indexOf(": ");
	const project = at > 0 ? option.label.slice(0, at) : "";
	const title = at > 0 ? option.label.slice(at + 2) : option.label;
	return (
		<button className="pwa-li" data-plain onClick={() => nav.openItem(`${item.hostId}:${option.openProject}:${option.openItem}`)} type="button">
			<span className="pwa-li-x">
				{title}
				{project ? <small>{project}</small> : null}
			</span>
			<Icon name="go" small />
		</button>
	);
}
