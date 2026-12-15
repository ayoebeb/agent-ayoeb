import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, Copy, ExternalLink, MessageSquare, X } from "@/components/app-icons";
import { aoBridge } from "../../lib/bridge";
import { compactAge } from "../../lib/crew";
import { LOCAL_HOST } from "../../lib/hosts";
import { isSupportedImageAttachment, purgeFileAttachments, useFileAttachments, type FileAttachment } from "../../hooks/useFileAttachments";
import { useOpenStandExplanation } from "../../hooks/useOpenStandExplanation";
import { answerStandItem, dismissStandItem, isStandQuestion, refreshStand, standItemKey, stillWaits, type StandAnswer, type StandItem } from "../../lib/stand";
import { useSessionLinkNavigation } from "../../lib/use-session-link-navigation";
import { cn } from "../../lib/utils";
import { AttachmentThumbnail } from "../chat/StagedAttachmentItems";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

type Pending = { answer: StandAnswer; label: string; revision: string };
type Draft = { revision: string; text: string; attachments?: FileAttachment[] };

// A half-written reply outlives its card: opening the explanation behind an item
// can leave the screen the card is on.
const replyDrafts = new Map<string, Draft>();

/**
 * One thing that waits on the user. An answer button only sends the answer to the
 * orchestrator that asked; nothing the item describes is performed here. An
 * answered card stays, collapsed, until its orchestrator updates or removes it,
 * the user dismisses it, or it expires.
 */
export function StandItemCard({ item, now, showProject = false, hostLabel }: {
	item: StandItem;
	now: number;
	/** Name the project, for a list that spans several. */
	showProject?: boolean;
	/** The linked computer the item is from. */
	hostLabel?: string;
}) {
	const { t } = useTranslation();
	const openExplanation = useOpenStandExplanation();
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
	// They stay with the draft, so a card that leaves the screen comes back whole.
	// Work still reading is keyed by the draft and its revision, so it survives the
	// card leaving the screen and never reaches a replacement of the item.
	const revision = item.revision;
	const keepFiles = useCallback((next: FileAttachment[]) => {
		const kept = replyDrafts.get(draftKey);
		if (kept?.revision === revision) replyDrafts.set(draftKey, { ...kept, attachments: next });
		setDraftState((current) => (current?.revision === revision ? { ...current, attachments: next } : current));
	}, [draftKey, revision]);
	const sharedKey = `stand-reply:${draftKey}@${revision}`;
	const files = useFileAttachments({
		initialKey: sharedKey,
		initialAttachments: draft?.revision === item.revision ? draft.attachments : undefined,
		onAttachmentsChange: keepFiles,
	});
	const clearFiles = files.clear;
	const setDraft = (next: Draft | undefined) => {
		if (next) replyDrafts.set(draftKey, next);
		else {
			replyDrafts.delete(draftKey);
			// Discarding cancels reads an earlier mount of this card left running.
			purgeFileAttachments(sharedKey);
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
	// A reply that is gone (closed, or its card replaced) keeps no images.
	useEffect(() => {
		if (!writing) {
			purgeFileAttachments(sharedKey);
			clearFiles();
		}
	}, [writing, sharedKey, clearFiles]);
	// A replaced item retires the old revision's reads and image bytes; its draft
	// text stays for the changed-item notice.
	const previousKey = useRef(sharedKey);
	useEffect(() => {
		if (previousKey.current === sharedKey) return;
		purgeFileAttachments(previousKey.current);
		previousKey.current = sharedKey;
	}, [sharedKey]);
	// Only images are claimed from the clipboard; text pastes as it always did.
	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const images = Array.from(event.clipboardData?.files ?? []).filter((file) => isSupportedImageAttachment(file.type));
		if (images.length === 0) return;
		if (!event.clipboardData.getData("text/plain")) event.preventDefault();
		void files.addFiles(images);
	};
	const canSend = Boolean(text.trim()) || files.attachments.length > 0;
	const recommendedFirst = item.options.map((option, index) => ({ ...option, index }));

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
	const send = (answer: StandAnswer, revision: string) => run(() => answerStandItem({ ...item, revision }, answer));
	const dismiss = (
		<Button aria-label={t("stand.dismissItem", { title: item.title })} disabled={sending} onClick={() => void run(() => dismissStandItem(item))} size="xs" variant="quiet">
			{t("stand.dismiss")}
		</Button>
	);
	// --confirm items show what will be sent before a button sends it. Words the
	// user typed and sent themselves need no second step.
	const pick = (answer: StandAnswer, label: string) => {
		setDraft(undefined);
		if (item.confirm) setConfirming({ answer, label, revision: item.revision });
		else void send(answer, item.revision);
	};

	return (
		<li
			className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-interactive-hover px-3 py-2.5"
			data-item-id={item.id}
			data-testid="stand-item"
		>
			<div className="flex min-w-0 items-start gap-2">
				<span aria-hidden="true" className={cn("mt-1.5 size-2 shrink-0 rounded-full", stillWaits(item) ? "bg-status-needs-you" : "bg-muted-foreground")} />
				<Pressable
					className="min-w-0 flex-1 break-words text-left text-control font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
					onClick={() => openExplanation(item)}
				>
					{item.title}
				</Pressable>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={t("stand.openExplanationFor", { title: item.title })}
							className="-mt-0.5 shrink-0"
							onClick={() => openExplanation(item)}
							size="icon-xs"
							variant="quiet"
						>
							<MessageSquare />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("stand.openExplanation")}</TooltipContent>
				</Tooltip>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-4 text-caption text-passive">
				{showProject && item.projectName ? <Badge className="max-w-full" data-testid="stand-project"><span className="truncate">{item.projectName}</span></Badge> : null}
				{hostLabel ? <span className="min-w-0 truncate">{hostLabel}</span> : null}
				{item.who ? <span className="min-w-0 truncate">{item.who}</span> : null}
				<span className="tabular-nums">{t(`crew.age.${age.unit}`, { count: age.count })}</span>
			</div>
			{answered ? null : (
				<>
					{item.detail ? <p className="whitespace-pre-line break-words pl-4 text-sm text-muted-foreground">{item.detail}</p> : null}
					{item.command ? <CopyableCommand command={item.command} /> : null}
					{item.link ? <ItemLink link={item.link} remoteHost={remoteHost} /> : null}
				</>
			)}

			{answered ? (
				<div className="flex flex-col gap-1 pl-4" data-testid="stand-answered" role="status">
					<p className="flex items-start gap-1.5 text-sm text-foreground">
						{item.unconfirmed ? (
							<AlertTriangle aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-status-in-review" />
						) : (
							<Check aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-success" />
						)}
						<span className="min-w-0 break-words">{t("stand.answered", { answer: item.answer })}</span>
					</p>
					{item.unconfirmed ? <p className="break-words text-caption text-muted-foreground">{t("stand.unconfirmed")}</p> : null}
					<div>{dismiss}</div>
				</div>
			) : pending ? (
				<div className="flex flex-col gap-1.5 pl-4" data-testid="stand-confirm">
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
			) : (
				<div className="flex flex-wrap items-center gap-1.5 pl-4">
					{recommendedFirst.map((option) => (
						<Button
							className="h-auto min-h-6 max-w-full whitespace-normal py-0.5 text-left"
							data-recommended={option.recommended || undefined}
							disabled={sending}
							key={option.index}
							onClick={() => pick({ kind: "option", option: option.index }, option.label)}
							size="xs"
							variant={option.recommended ? "accent" : "secondary"}
						>
							{option.label}
							{option.recommended ? <span className="font-normal opacity-80">· {t("stand.recommended")}</span> : null}
						</Button>
					))}
					{/* The question of notify-user is answered in words: "done" would not answer it. */}
					{!isStandQuestion(item) ? (
						<Button disabled={sending} onClick={() => pick({ kind: "done" }, t("stand.done"))} size="xs" variant="ghost">
							{t("stand.done")}
						</Button>
					) : null}
					<Button aria-expanded={writing} disabled={sending} onClick={() => setDraft(writing ? undefined : { revision: item.revision, text: "" })} size="xs" variant="ghost">
						{t("stand.reply")}
					</Button>
					{dismiss}
					{sending ? <span className="text-caption text-passive" role="status">{t("stand.sending")}</span> : null}
				</div>
			)}

			{droppedDraft && !answered ? <p className="pl-4 text-caption text-destructive" role="alert">{t("stand.draftDropped")}</p> : null}
			{writing && !answered && !pending ? (
				<form
					className="flex flex-col gap-1.5 pl-4"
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
						maxLength={2000}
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
					{files.error ? <p className="break-words text-caption text-destructive" role="alert">{files.error}</p> : null}
					<div>
						<Button disabled={sending || files.preparing || !canSend} size="xs" type="submit" variant="secondary">
							{t("stand.send")}
						</Button>
					</div>
				</form>
			) : null}
			{error ? <p className="break-words pl-4 text-caption text-destructive" role="alert">{t("stand.failed", { error })}</p> : null}
		</li>
	);
}

/** Text the user copies and runs themselves; AO never runs it. */
function CopyableCommand({ command }: { command: string }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	const reset = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(reset.current), []);
	const copy = async () => {
		try {
			await aoBridge.clipboard.writeText(command);
		} catch {
			return;
		}
		setCopied(true);
		window.clearTimeout(reset.current);
		reset.current = window.setTimeout(() => setCopied(false), 2000);
	};
	return (
		<div className="ml-4 flex min-w-0 items-start gap-1 rounded-md bg-background px-2 py-1.5" data-testid="stand-command">
			<pre className="board-scrollbar max-h-32 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all font-mono text-caption text-foreground">{command}</pre>
			<Button aria-label={copied ? t("stand.copied") : t("stand.copyCommand")} onClick={() => void copy()} size="xs" variant="quiet">
				{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
				{copied ? t("stand.copied") : t("stand.copy")}
			</Button>
		</div>
	);
}

/** An ao:// link opens that session in the app; a web link opens in the browser. */
export function ItemLink({ link, remoteHost }: { link: string; remoteHost?: string }) {
	const { t } = useTranslation();
	const openSessionLink = useSessionLinkNavigation(remoteHost);
	const open = () => {
		if (link.startsWith("ao://")) openSessionLink(link);
		else if (/^https?:\/\//i.test(link)) void aoBridge.app.openExternal(link);
	};
	return (
		<div className="min-w-0 pl-4">
			<Button className="h-auto max-w-full px-0" onClick={open} size="xs" title={link} variant="link">
				<ExternalLink aria-hidden="true" className="shrink-0" />
				<span className="truncate">{link.startsWith("ao://") ? t("stand.openLink") : link.replace(/^https?:\/\//i, "")}</span>
			</Button>
		</div>
	);
}
