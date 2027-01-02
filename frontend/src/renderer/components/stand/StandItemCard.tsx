import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, ChevronRight, Copy, Ellipsis, ExternalLink, MessageSquare, X } from "@/components/app-icons";
import { aoBridge } from "../../lib/bridge";
import { compactAge } from "../../lib/crew";
import { LOCAL_HOST } from "../../lib/hosts";
import { isSupportedImageAttachment, useFileAttachments } from "../../hooks/useFileAttachments";
import { useNavigate } from "@tanstack/react-router";
import { useStand } from "../../hooks/useStand";
import { requestStandCard } from "../../lib/stand-open";
import {
	answerStandItem,
	dismissStandItem,
	isStandAwaitingDue,
	isStandItemStale,
	isStandQuestion,
	keepStandItem,
	refreshStand,
	standCategory,
	standDueDate,
	standItemKey,
	type StandAnswer,
	type StandItem,
} from "../../lib/stand";
import { recordStandDone } from "../../lib/stand-board";
import { useSessionLinkNavigation } from "../../lib/use-session-link-navigation";
import { cn } from "../../lib/utils";
import { AttachmentThumbnail } from "../chat/StagedAttachmentItems";
import { StandExplanation } from "./StandExplanation";
import { UnderstoodMailSummary, useMailRows } from "./UnderstoodMailSummary";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";

type Pending = { answer: StandAnswer; label: string; revision: string };
/** hadImages: the reply had pasted screenshots, which a restored draft does not keep. */
type Draft = { revision: string; text: string; hadImages?: boolean };

// A half-written reply outlives its card: opening the explanation behind an item
// can leave the screen the card is on.
const replyDrafts = new Map<string, Draft>();


type MenuEntry = { key: string; label: string; onSelect: () => void; /** The app's own cards: a line that opens another card, or the quiet "Minder hiervan". */ kind?: "line" | "less" };

/** The app's own cards (morning, clean-up, mail answers, stopped assistant) have no chat behind them. */
const OWN_CARD_OWNER = "system";
const LESS_OF_THIS = "Minder hiervan";

/**
 * One thing that waits on the user: a title, a line of meta, one button and a
 * menu with the rest; the explanation opens on a click. An answer button only
 * sends the answer to the orchestrator that asked; nothing the item describes is
 * performed here. An answered card stays, collapsed, until its orchestrator
 * updates or removes it, the user dismisses it, or it expires.
 */
export function StandItemCard({ item, now, copies = 1, nested = false, opened: openedByList, onOpenedChange, onBusyChange, highlighted = false, showProject = false, hostLabel, layout = "row" }: {
	item: StandItem;
	now: number;
	/** How many open items this card stands for; the list shows the others while it is opened. */
	copies?: number;
	/** One of those others. */
	nested?: boolean;
	/** For a list that keeps which cards are opened; without it the card does. */
	opened?: boolean;
	onOpenedChange?: (opened: boolean) => void;
	/** Called while a reply or a confirmation is open, which a list must not move or hide. */
	onBusyChange?: (busy: boolean) => void;
	/** The one card under "Do now". */
	highlighted?: boolean;
	/** Name the project, for a list that spans several. */
	showProject?: boolean;
	/** The linked computer the item is from. */
	hostLabel?: string;
	/** "panel": the item's detail panel on the Stand board, always opened, its explanation inline. */
	layout?: "row" | "panel";
}) {
	const { t, i18n } = useTranslation();
	const panel = layout === "panel";
	const [ownOpened, setOwnOpened] = useState(false);
	const opened = panel || (openedByList ?? ownOpened);
	const setOpened = (next: boolean) => {
		setOwnOpened(next);
		onOpenedChange?.(next);
	};
	const openLink = useOpenItemLink(item.hostId === LOCAL_HOST ? undefined : item.hostId);
	const [explaining, setExplaining] = useState(panel && item.sessionId !== OWN_CARD_OWNER);
	const showExplanation = () => {
		setExplaining(true);
		setOpened(true);
	};
	const queryClient = useQueryClient();
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string>();
	// What the user started belongs to the version of the item they started it on:
	// a replacement under the same id is a new question, which neither a half-made
	// confirmation nor a half-written reply may reach.
	const [confirming, setConfirming] = useState<Pending>();
	const draftKey = standItemKey(item);
	const [draft, setDraftState] = useState(() => replyDrafts.get(draftKey));
	// Pasted screenshots are the chat composer's attachments: the same reading,
	// caps and thumbnails, sent with the reply as files the orchestrator can open.
	// They live only in the open reply editor: closing it, leaving the screen or a
	// replaced item drops them and cancels any read still running (the text stays).
	const files = useFileAttachments();
	const clearFiles = files.clear;
	useEffect(() => clearFiles, [clearFiles]);
	const setDraft = (next: Draft | undefined) => {
		if (next) replyDrafts.set(draftKey, next);
		else {
			replyDrafts.delete(draftKey);
			clearFiles();
		}
		setDraftState(next);
	};
	const textId = useId();
	const answered = Boolean(item.answeredAt);
	const age = compactAge(now - Date.parse(item.updatedAt));
	const remoteHost = item.hostId === LOCAL_HOST ? undefined : item.hostId;
	const pending = confirming?.revision === item.revision ? confirming : undefined;
	const writing = draft !== undefined && draft.revision === item.revision;
	const text = writing ? draft.text : "";
	// Say why the reply box closed, so typed words do not just vanish.
	const droppedDraft = !writing && Boolean(draft?.text.trim());
	// Remember that screenshots were pasted, so a draft restored without them says so
	// instead of letting an incomplete reply go out unnoticed.
	// A screenshot still being read counts: leaving now discards it too.
	const imageCount = files.attachments.length + files.pendingAttachments.length;
	const lastImageCount = useRef(0);
	useEffect(() => {
		const before = lastImageCount.current;
		lastImageCount.current = imageCount;
		const kept = replyDrafts.get(draftKey);
		if (!kept || kept.revision !== item.revision) return;
		const hadImages = imageCount > 0 ? true : before > 0 ? false : kept.hadImages;
		if (Boolean(hadImages) === Boolean(kept.hadImages)) return;
		const next = { ...kept, hadImages };
		replyDrafts.set(draftKey, next);
		setDraftState(next);
	}, [imageCount, draftKey, item.revision]);
	const lostImages = writing && Boolean(draft?.hadImages) && imageCount === 0;
	// A reply that is gone (closed, or its card replaced) keeps no images.
	useEffect(() => {
		if (!writing) clearFiles();
	}, [writing, clearFiles]);
	// Only images are claimed from the clipboard; text pastes as it always did.
	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const images = Array.from(event.clipboardData?.files ?? []).filter((file) => isSupportedImageAttachment(file.type));
		if (images.length === 0) return;
		if (!event.clipboardData.getData("text/plain")) event.preventDefault();
		void files.addFiles(images);
	};
	const canSend = Boolean(text.trim()) || files.attachments.length > 0;
	// Reading counts too: a card that moved would close its explanation mid-read.
	const busy = !answered && (writing || Boolean(pending) || (opened && explaining));
	const reportBusy = useRef(onBusyChange);
	reportBusy.current = onBusyChange;
	useEffect(() => {
		if (!busy) return;
		reportBusy.current?.(true);
		return () => reportBusy.current?.(false);
	}, [busy]);
	// The app's own cards (the morning card) hold lines that open another card and a
	// button for the phone's swipe deck. A line whose card is answered or gone
	// disappears; the deck button has no place on a computer.
	const opensCards = item.options.some((entry) => entry.openItem || entry.deck);
	const stillWaiting = useStand({ kind: "all" }, opensCards);
	const waitingKeys = useMemo(
		() => new Set(stillWaiting.items.filter((entry) => !entry.answeredAt || entry.unconfirmed).map((entry) => standItemKey(entry))),
		[stillWaiting.items],
	);
	const ownCard = item.sessionId === OWN_CARD_OWNER;
	// The mail card shows one row per mail with the assistant's summary; the lines made by
	// code (the card's detail) only show while there are no summaries.
	const mailRows = useMailRows(ownCard && item.id === "mail-understood");
	const navigate = useNavigate();
	// A line opens that card in its project's Stand: the project board, the Stand view, the card selected.
	const openLine = (projectId: string, id: string) => {
		requestStandCard({ hostId: item.hostId, projectId, id });
		void navigate({ to: "/projects/$projectId", params: { projectId } });
	};
	const stale = isStandItemStale(item, now);
	const due = standCategory(item) === "later" ? standDueDate(item) : undefined;

	const run = async (action: () => Promise<void>) => {
		setSending(true);
		setError(undefined);
		try {
			await action();
			setConfirming(undefined);
			setDraft(undefined);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			await refreshStand(queryClient);
			setSending(false);
		}
	};
	const send = (answer: StandAnswer, revision: string) =>
		run(async () => {
			await answerStandItem({ ...item, revision }, answer);
			recordStandDone(item);
		});
	const dismiss = () =>
		void run(async () => {
			await dismissStandItem(item);
			recordStandDone(item);
		});
	// --confirm items show what will be sent before a button sends it. Words the
	// user typed and sent themselves need no second step.
	const pick = (answer: StandAnswer, label: string) => {
		setDraft(undefined);
		if (item.confirm) setConfirming({ answer, label, revision: item.revision });
		else void send(answer, item.revision);
	};

	// One button on the card, everything else in the menu. The button is the
	// orchestrator's recommendation, else its first choice, else the one thing the
	// item offers.
	const reply: MenuEntry = {
		key: "reply",
		label: t("stand.reply"),
		onSelect: () => setDraft(writing ? undefined : { revision: item.revision, text: "" }),
	};
	const option = (entry: StandItem["options"][number], index: number): MenuEntry => ({
		key: `option-${index}`,
		label: entry.label,
		kind: entry.openItem ? "line" : ownCard && entry.label === LESS_OF_THIS ? "less" : undefined,
		onSelect: entry.openItem
			? () => openLine(entry.openProject ?? "", entry.openItem ?? "")
			: () => pick({ kind: "option", option: index }, entry.label),
	});
	const optionEntries = item.options.flatMap((entry, index) => {
		if (entry.deck) return [];
		if (entry.openItem && !waitingKeys.has(`${item.hostId}:${entry.openProject}:${entry.openItem}`)) return [];
		return [option(entry, index)];
	});
	// The question of notify-user is answered in words: "done" would not answer it.
	const done: MenuEntry[] = isStandQuestion(item) ? [] : [{ key: "done", label: t("stand.done"), onSelect: () => pick({ kind: "done" }, t("stand.done")) }];
	const dismissEntry: MenuEntry = { key: "dismiss", label: t("stand.dismiss"), onSelect: dismiss };
	const [copied, copyCommand] = useCopyCommand(item.command);
	const copy: MenuEntry[] = item.command
		? [{
			key: "copy",
			label: t(copied ? "stand.copied" : "stand.copyCommand"),
			onSelect: () => {
				// The opened card shows the command, and that it was copied.
				setOpened(true);
				copyCommand();
			},
		}]
		: [];
	const link: MenuEntry[] = item.link ? [{ key: "link", label: t("stand.openLink"), onSelect: () => openLink(item.link) }] : [];
	// What runs or waits on someone else is not answered: it can be read, opened and removed.
	// The app's own cards have no chat behind them: no reply, no "done", no explanation.
	// Lines first, then the answers, the quiet "Minder hiervan" last.
	const all = item.group === "others"
		? [...link, dismissEntry]
		: ownCard
			? [...optionEntries.filter((entry) => entry.kind === "line"), ...optionEntries.filter((entry) => !entry.kind), ...link, dismissEntry, ...optionEntries.filter((entry) => entry.kind === "less")]
			: [...optionEntries, reply, ...done, ...copy, ...link, dismissEntry];
	const recommended = item.options.findIndex((entry) => entry.recommended);
	const primaryKey = item.group === "others" ? (link.length > 0 ? "link" : "dismiss") : item.options.length > 0
		? (recommended >= 0 ? `option-${recommended}` : (ownCard ? optionEntries.find((entry) => !entry.kind)?.key : optionEntries[0]?.key) ?? (ownCard ? "dismiss" : "reply"))
		: isStandQuestion(item) ? "reply"
		: copy.length > 0 ? "copy"
		: link.length > 0 ? "link"
		: standCategory(item) === "info" ? "dismiss"
		: "done";
	const primary = all.find((entry) => entry.key === primaryKey);
	const menu: MenuEntry[] = [
		...all.filter((entry) => entry.key !== primaryKey),
		...(ownCard ? [] : [{ key: "explanation", label: t("stand.showExplanation"), onSelect: showExplanation }]),
	];
	// A started reply or confirmation shows what it is about.
	const expanded = opened || writing || Boolean(pending);
	// An opened card shows everything it offers as buttons, the recommended one first;
	// a closed one shows that one and keeps the rest in its menu.
	const showActions = expanded && !answered && !pending;
	const actionButton = (entry: MenuEntry) => (
		<Button
			aria-expanded={entry.key === "reply" ? writing : undefined}
			className={cn("h-auto min-h-6 min-w-0 max-w-full shrink whitespace-normal py-0.5 text-left", entry.kind === "line" && "w-full justify-start")}
			data-recommended={(entry.key === primaryKey && recommended >= 0) || undefined}
			disabled={sending}
			key={entry.key}
			onClick={entry.onSelect}
			size="xs"
			title={entry.key === "link" ? item.link : undefined}
			variant={entry.kind === "less" ? "link" : entry.kind === "line" || entry.key === "dismiss" ? "quiet" : entry.key === primaryKey ? "accent" : "secondary"}
		>
			{entry.label}
			{entry.kind === "line" ? <ChevronRight aria-hidden="true" className="ml-auto shrink-0" /> : null}
		</Button>
	);
	const meta = [
		hostLabel,
		t(`crew.age.${age.unit}`, { count: age.count }),
		copies > 1 ? t("stand.copies", { count: copies }) : undefined,
		due ? t(isStandAwaitingDue(item, now) ? "stand.comesBack" : "stand.due", { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }).format(due) }) : undefined,
	].filter(Boolean).join(" · ");
	const moreMenu = (entries: MenuEntry[]) => (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger asChild>
				<Button aria-label={t("stand.moreFor", { title: item.title })} className="shrink-0" disabled={sending} size="icon-xs" variant="quiet">
					<Ellipsis aria-hidden="true" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="end"
				className="max-w-72"
				// "Reply" opens a text box that takes the focus; the menu must not take it back.
				onCloseAutoFocus={(event) => {
					if (writing) event.preventDefault();
				}}
			>
				{entries.map((entry) => (
					<DropdownMenuItem key={entry.key} onSelect={entry.onSelect}>
						<span className="min-w-0 break-words">{entry.label}</span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);

	const replyBox = writing ? (
	<form
		className="flex flex-col gap-1.5"
		onSubmit={(event) => {
			event.preventDefault();
			// Ctrl+Enter submits without the button, so its guards live here.
			if (canSend && !sending && !files.preparing) void send({ kind: "text", text: text.trim(), ...(files.attachments.length > 0 ? { attachments: files.toPayload() } : {}) }, draft.revision);
		}}
	>
		<label className="sr-only" htmlFor={textId}>{t("stand.replyLabel", { title: item.title })}</label>
		<textarea
			autoFocus
			className="min-h-16 w-full resize-y rounded-md border border-transparent bg-input/50 px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
			id={textId}
			onChange={(event) => setDraft({ ...draft, text: event.target.value })}
			onPaste={onPaste}
			onKeyDown={(event) => {
				if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
					event.preventDefault();
					event.currentTarget.form?.requestSubmit();
				}
			}}
			placeholder={t("stand.replyPlaceholder")}
			value={text}
		/>
		{files.attachments.length > 0 || files.pendingAttachments.length > 0 ? (
			<ul aria-label={t("stand.replyAttachments")} className="flex flex-wrap items-center gap-1.5" data-testid="stand-reply-attachments">
				{files.attachments.map((file) => (
					<li className="flex items-center gap-1.5 rounded-md bg-background py-0.5 pl-0.5 pr-1" key={file.id}>
						{file.dataUrl ? <AttachmentThumbnail name={file.name} src={file.dataUrl} /> : null}
						<span className="max-w-[120px] truncate text-caption text-muted-foreground" title={file.name}>{file.name}</span>
						<Button aria-label={t("chat.attachment.remove", { name: file.name })} disabled={sending} onClick={() => files.remove(file.id)} size="icon-xs" type="button" variant="destructive-ghost">
							<X aria-hidden="true" className="size-3" />
						</Button>
					</li>
				))}
				{files.pendingAttachments.map((file) => (
					<li aria-label={file.name} className="rounded-md bg-background px-1.5 py-0.5 text-caption text-passive" key={file.id} role="status">{file.name}</li>
				))}
			</ul>
		) : null}
		{lostImages ? <p className="break-words text-caption text-destructive" role="alert">{t("stand.screenshotLost")}</p> : null}
		{files.error ? <p className="break-words text-caption text-destructive" role="alert">{files.error}</p> : null}
		<div>
			<Button disabled={sending || files.preparing || !canSend} size="xs" type="submit" variant="secondary">
				{t("stand.send")}
			</Button>
		</div>
	</form>
	) : null;

	const Root = panel ? "div" : "li";
	return (
		<Root
			className={cn(
				"flex min-w-0 flex-col gap-2",
				!panel && "rounded-lg border border-transparent bg-interactive-hover px-3 py-2.5",
				!panel && stale && "border-dashed border-border bg-transparent",
				!panel && highlighted && "border-accent bg-interactive-active py-3",
				nested && "ml-3",
			)}
			data-item-id={item.id}
			data-stand-key={standItemKey(item)}
			data-stale={stale || undefined}
			data-testid="stand-item"
		>
			{panel ? null : <div className="flex min-w-0 flex-wrap items-center gap-2">
				<Pressable
					aria-expanded={expanded}
					className="min-w-0 flex-[999_1_10rem] text-left focus-visible:outline-2 focus-visible:outline-ring"
					onClick={() => setOpened(!opened)}
				>
					<span
						className={cn(
							"block text-control font-medium",
							highlighted || expanded ? "break-words" : "truncate",
							stale ? "text-muted-foreground" : "text-foreground",
						)}
						title={item.title}
					>
						{item.title}
					</span>
					<span className="mt-0.5 flex min-w-0 items-center gap-2 text-caption text-passive">
						{showProject && item.projectName ? <Badge className="min-w-0 max-w-[50%]" data-testid="stand-project"><span className="truncate">{item.projectName}</span></Badge> : null}
						<span className="min-w-0 truncate tabular-nums" data-testid="stand-meta">{meta}</span>
					</span>
				</Pressable>
				{pending ? null : answered ? (
					<Button aria-label={t("stand.dismissItem", { title: item.title })} disabled={sending} onClick={dismiss} size="xs" variant="quiet">
						{t("stand.dismiss")}
					</Button>
				) : showActions ? null : (
					<div className="flex min-w-0 max-w-full items-center gap-1.5">
						{primary ? actionButton(primary) : null}
						{moreMenu(menu)}
					</div>
				)}
			</div>}
			{/* An extra line: the card keeps its normal answers, also on a computer whose build cannot keep an item. */}
			{stale && !writing && !pending ? (
				<div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="stand-stale">
					<span className="text-caption text-muted-foreground">{t("stand.staleQuestion")}</span>
					<Button disabled={sending} onClick={() => void run(() => keepStandItem(item))} size="xs" variant="secondary">
						{t("stand.keep")}
					</Button>
					<Button disabled={sending} onClick={dismiss} size="xs" variant="ghost">
						{t("stand.remove")}
					</Button>
				</div>
			) : null}
			{expanded && !answered ? (
				<div className="flex min-w-0 flex-col items-start gap-1.5" data-testid="stand-details">
					{showActions ? (
						<div className="flex w-full min-w-0 flex-col gap-2 rounded-md border border-accent bg-interactive-active px-3 py-2" data-testid="stand-next-action">
							<div className="min-w-0">
								<p className="text-caption text-muted-foreground">{t("stand.whatToDo")}</p>
								<p className="break-words text-sm font-medium text-foreground">{primary?.key === "dismiss" && !ownCard ? t("stand.nothingToDo") : item.title}</p>
							</div>
							<div className="flex min-w-0 flex-wrap gap-1.5" data-testid="stand-actions">
								{(ownCard ? all : [...(primary ? [primary] : []), ...all.filter((entry) => entry.key !== primaryKey)]).map(actionButton)}
							</div>
							{replyBox}
						</div>
					) : null}
					{item.detail && mailRows.rows.length === 0 ? <p className="whitespace-pre-line break-words text-sm text-muted-foreground">{item.detail}</p> : null}
					{ownCard && item.id === "mail-understood" ? <UnderstoodMailSummary {...mailRows} /> : null}
					{item.who ? <p className="break-words text-caption text-passive">{item.who}</p> : null}
					{item.command ? <CopyableCommand command={item.command} copied={copied} onCopy={showActions ? undefined : copyCommand} /> : null}
					{item.link && !showActions ? <ItemLink link={item.link} remoteHost={remoteHost} /> : null}
					{panel || ownCard ? null : (
						<Button aria-expanded={explaining} className="h-auto px-0" onClick={() => setExplaining(!explaining)} size="xs" variant="link">
							<MessageSquare aria-hidden="true" className="shrink-0" />
							{t(explaining ? "stand.hideExplanation" : "stand.showExplanation")}
						</Button>
					)}
					{explaining && !ownCard ? <StandExplanation item={item} key={`${item.sourceSessionId}:${item.sourceTurnId}`} onLinkOpen={openLink} /> : null}
				</div>
			) : null}
			{sending ? <span className="text-caption text-passive" role="status">{t("stand.sending")}</span> : null}

			{answered ? (
				<div className="flex flex-col gap-1" data-testid="stand-answered" role="status">
					<p className="flex items-start gap-1.5 text-sm text-foreground">
						{item.unconfirmed ? (
							<AlertTriangle aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-status-in-review" />
						) : (
							<Check aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-success" />
						)}
						<span className="min-w-0 break-words">{t("stand.answered", { answer: item.answer })}</span>
					</p>
					{item.unconfirmed ? <p className="break-words text-caption text-muted-foreground">{t("stand.unconfirmed")}</p> : null}
				</div>
			) : pending ? (
				<div className="flex flex-col gap-1.5" data-testid="stand-confirm">
					<p className="break-words text-sm font-medium text-foreground">{t("stand.confirmQuestion", { answer: pending.label })}</p>
					<div className="flex flex-wrap gap-1.5">
						<Button disabled={sending} onClick={() => void send(pending.answer, pending.revision)} size="xs" variant="accent">
							{t("stand.confirmSend")}
						</Button>
						<Button disabled={sending} onClick={() => setConfirming(undefined)} size="xs" variant="quiet">
							{t("confirm.cancel")}
						</Button>
					</div>
				</div>
			) : null}

			{droppedDraft && !answered ? <p className="text-caption text-destructive" role="alert">{t("stand.draftDropped")}</p> : null}
			{error ? <p className="break-words text-caption text-destructive" role="alert">{t("stand.failed", { error })}</p> : null}
		</Root>
	);
}

/** Copies a command, and says so for a moment. */
function useCopyCommand(command: string): [copied: boolean, copy: () => void] {
	const [copied, setCopied] = useState(false);
	const reset = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(reset.current), []);
	const copy = () => {
		void aoBridge.clipboard.writeText(command).then(() => {
			setCopied(true);
			window.clearTimeout(reset.current);
			reset.current = window.setTimeout(() => setCopied(false), 2000);
		}, () => undefined);
	};
	return [copied, copy];
}

/** Text the user copies and runs themselves; AO never runs it. Without `onCopy` the card's own buttons copy it. */
function CopyableCommand({ command, copied, onCopy }: { command: string; copied: boolean; onCopy?: () => void }) {
	const { t } = useTranslation();
	return (
		<div className="flex w-full min-w-0 items-start gap-1 rounded-md bg-background px-2 py-1.5" data-testid="stand-command">
			<pre className="board-scrollbar max-h-32 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all font-mono text-caption text-foreground">{command}</pre>
			{onCopy ? (
				<Button aria-label={copied ? t("stand.copied") : t("stand.copyCommand")} onClick={onCopy} size="xs" variant="quiet">
					{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
					{copied ? t("stand.copied") : t("stand.copy")}
				</Button>
			) : null}
		</div>
	);
}

/** An ao:// link opens that session in the app; a web link opens in the browser. */
function useOpenItemLink(remoteHost?: string): (link: string) => void {
	const openSessionLink = useSessionLinkNavigation(remoteHost);
	return (link) => {
		if (link.startsWith("ao://")) openSessionLink(link);
		else if (/^https?:\/\//i.test(link)) void aoBridge.app.openExternal(link);
	};
}

export function ItemLink({ className, link, remoteHost }: { className?: string; link: string; remoteHost?: string }) {
	const { t } = useTranslation();
	const openLink = useOpenItemLink(remoteHost);
	return (
		<div className={cn("min-w-0 max-w-full", className)}>
			<Button className="h-auto max-w-full px-0" onClick={() => openLink(link)} size="xs" title={link} variant="link">
				<ExternalLink aria-hidden="true" className="shrink-0" />
				<span className="truncate">{link.startsWith("ao://") ? t("stand.openLink") : link.replace(/^https?:\/\//i, "")}</span>
			</Button>
		</div>
	);
}
