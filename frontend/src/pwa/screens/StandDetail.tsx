import { useMemo, useRef, useState } from "react";
import { isStandQuestion, standItemKey, type StandItem } from "../../renderer/lib/stand-model";
import { Icon } from "../components/Icon";
import { MessageText } from "../components/MessageText";
import { Sheet } from "../components/Sheet";
import { describeError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { replyDraftKey, useDraft } from "../lib/drafts";
import { prepareImage, type PreparedImage } from "../lib/images";
import { classifyLink, PC_ONLY_NOTE } from "../lib/links";
import { LinkScopeContext, useOpener } from "../lib/open-context";
import { useStandAction } from "../lib/queries";

type Pending = { label: string; run?: () => void; option?: number };

/**
 * One Stand item as a sheet from the bottom: what it is, the choices as big
 * buttons where the thumb rests, then Reply, Later and Done in one row, and the
 * explanation folded away. A choice that is hard to undo asks once more.
 * `confirmOption` opens the sheet already on that question (the big button on
 * the Stand card goes straight to it).
 */
export function StandDetail({ item, onClose, confirmOption, onSent }: { item: StandItem; onClose: () => void; confirmOption?: number; onSent?: () => void }) {
	return (
		<Sheet className="pwa-stand-sheet" history label={item.title} onClose={onClose}>
			{(close) => <StandBody confirmOption={confirmOption} item={item} onClose={close} onSent={onSent} />}
		</Sheet>
	);
}

function StandBody({ item, onClose, confirmOption, onSent }: { item: StandItem; onClose: () => void; confirmOption?: number; onSent?: () => void }) {
	const { answer, keep, dismiss } = useStandAction();
	const waitsOnOthers = item.group === "others";
	// A half-typed reply is kept per item as it is typed: closing the card in any way keeps it, sending it clears it.
	const { text, change: setText, clear: clearReply } = useDraft(replyDraftKey(standItemKey(item)));
	const [restored] = useState(() => text.length > 0);
	const [images, setImages] = useState<PreparedImage[]>([]);
	const [replying, setReplying] = useState(() => !waitsOnOthers && (restored || (item.options.length === 0 && isStandQuestion(item))));
	const [pending, setPending] = useState<Pending | undefined>(() => {
		const option = confirmOption === undefined ? undefined : item.options[confirmOption];
		if (!option || !item.confirm) return undefined;
		return { label: option.label, option: confirmOption };
	});
	const [error, setError] = useState<string>();
	const [copied, setCopied] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const busy = answer.isPending || keep.isPending || dismiss.isPending;
	const opener = useOpener();
	const scope = useMemo(() => ({ sessionId: item.sessionId || undefined }), [item.sessionId]);
	// The card's link: a web address opens outside the app; a chat or a file opens in it; the PC's own addresses explain themselves.
	const link = classifyLink(item.link);

	/** `sent`: the request is an answer, so the Stand says "Sent" once the sheet has gone. */
	function settle<T>(request: Promise<T>, sent = false) {
		setError(undefined);
		setPending(undefined);
		request.then(
			() => {
				if (sent) {
					clearReply();
					onSent?.();
				}
				onClose();
			},
			(failure: unknown) => setError(describeError(failure)),
		);
	}
	const sendOption = (index: number) => settle(answer.mutateAsync({ item, answer: { kind: "option", option: index } }), true);
	// An item that asks for a second step shows it before anything is sent.
	function send(label: string, run: () => void) {
		if (item.confirm) setPending({ label, run });
		else run();
	}
	const askOption = (index: number) => {
		const label = item.options[index]?.label ?? "";
		if (item.confirm) setPending({ label, option: index });
		else sendOption(index);
	};
	const confirmNow = () => {
		if (!pending) return;
		if (pending.option !== undefined) sendOption(pending.option);
		else pending.run?.();
	};

	const sendReply = () => {
		const reply = text.trim();
		if (!reply && images.length === 0) return;
		send("your reply", () =>
			settle(answer.mutateAsync({ item, answer: { kind: "text", text: reply || "(photo)" }, attachments: images.map(({ mimeType, data }) => ({ mimeType, data })) }), true),
		);
	};

	async function addPhotos(files: FileList | null) {
		if (!files) return;
		try {
			const prepared = await Promise.all([...files].filter((file) => file.type.startsWith("image/")).map((file) => prepareImage(file)));
			setImages((current) => [...current, ...prepared]);
		} catch (failure) {
			setError(describeError(failure));
		}
	}

	return (
		<>
				<div className="pwa-sheet-top">
					<div aria-hidden="true" className="pwa-grab" data-grab />
					<button aria-label="Close" className="pwa-sheet-close" onClick={onClose} type="button">
						<Icon name="close" size={22} />
					</button>
				</div>
				<div className="pwa-sheet-scroll">
					<p className="pwa-meta">
						<i aria-hidden="true" className="pwa-dot" data-tone={waitsOnOthers ? undefined : "needs"} />
						{waitsOnOthers ? "Waiting" : "Do now"} · {item.projectName || item.projectId}
					</p>
					<h2 className="pwa-detail-title">{item.title}</h2>

					{item.detail ? (
						<div className="pwa-detail-text">
							<LinkScopeContext.Provider value={scope}>
								<MessageText text={item.detail} />
							</LinkScopeContext.Provider>
						</div>
					) : null}

					{item.command ? (
						<div className="pwa-command">
							<pre>{item.command}</pre>
							<button className="pwa-button pwa-button-secondary" onClick={() => void copyText(item.command).then((ok) => setCopied(ok))} type="button">
								{copied ? "Copied" : "Copy command"}
							</button>
						</div>
					) : null}

					{link.kind === "external" ? (
						<a className="pwa-button pwa-button-secondary" href={link.url} rel="noopener noreferrer" target="_blank">
							Open link
						</a>
					) : null}
					{link.kind === "session" || link.kind === "artifact" ? (
						<button className="pwa-button pwa-button-secondary" onClick={() => opener.openLink(item.link, scope)} type="button">
							{link.kind === "session" ? "Open chat" : "Open file"}
						</button>
					) : null}
					{link.kind === "local-page" ? (
						<button className="pwa-button pwa-button-secondary" onClick={() => opener.openLink(item.link, scope)} type="button">
							Open page
						</button>
					) : null}
					{link.kind === "pc-only" ? <p className="pwa-muted">{PC_ONLY_NOTE}</p> : null}

					{!waitsOnOthers && replying ? (
						<section className="pwa-reply">
							<label className="pwa-visually-hidden" htmlFor="pwa-reply">Reply</label>
							<textarea autoFocus={!isStandQuestion(item) && !restored ? true : undefined} id="pwa-reply" onChange={(event) => setText(event.target.value)} placeholder="Write your answer" rows={4} value={text} />
							{images.length > 0 ? (
								<ul aria-label="Photos" className="pwa-photos">
									{images.map((image, index) => (
										<li key={`${index}:${image.name}`}>
											<img alt={image.name} src={image.previewUrl} />
											<button aria-label={`Remove ${image.name}`} onClick={() => setImages((current) => current.filter((_, at) => at !== index))} type="button">
												×
											</button>
										</li>
									))}
								</ul>
							) : null}
							<div className="pwa-row">
								<input
									accept="image/*"
									aria-label="Attach a photo or screenshot"
									hidden
									multiple
									onChange={(event) => {
										void addPhotos(event.target.files);
										event.target.value = "";
									}}
									ref={fileInput}
									type="file"
								/>
								<button className="pwa-button pwa-button-secondary" onClick={() => fileInput.current?.click()} type="button">
									<Icon name="photo" size={22} />
									Attach photo
								</button>
								<button className="pwa-button pwa-button-primary" disabled={busy || (!text.trim() && images.length === 0)} onClick={sendReply} type="button">
									Send reply
								</button>
							</div>
						</section>
					) : null}

					{error ? <p className="pwa-error" role="alert">{error}</p> : null}
				</div>

				<div className="pwa-sheet-actions">
					{pending ? (
						<div aria-label="Confirm" className="pwa-confirm" role="alertdialog">
							<p className="pwa-confirm-title">Send “{pending.label}”?</p>
							<p className="pwa-muted">This one is hard to undo.</p>
							<div className="pwa-row pwa-row-even">
								<button className="pwa-button pwa-button-secondary" onClick={() => setPending(undefined)} type="button">
									Cancel
								</button>
								<button className="pwa-button pwa-button-primary" disabled={busy} onClick={confirmNow} type="button">
									Confirm
								</button>
							</div>
						</div>
					) : (
						<>
							{!waitsOnOthers && item.options.length > 0 ? (
								<div className="pwa-options">
									{item.options.map((option, index) => (
										<button
											className={`pwa-button pwa-button-big ${option.recommended ? "pwa-button-primary" : "pwa-button-secondary"}`}
											disabled={busy}
											key={`${index}:${option.label}`}
											onClick={() => askOption(index)}
											type="button"
										>
											<span>{option.label}</span>
											{option.recommended ? <span className="pwa-tag">Recommended</span> : null}
										</button>
									))}
								</div>
							) : null}
							<div className="pwa-row pwa-row-even">
								{!waitsOnOthers ? (
									<>
										<button aria-pressed={replying} className="pwa-button pwa-button-secondary" disabled={busy} onClick={() => setReplying(!replying)} type="button">
											Reply
										</button>
										<button className="pwa-button pwa-button-secondary" disabled={busy} onClick={() => settle(keep.mutateAsync(item))} type="button">
											Later
										</button>
										{/* Done is final and often not asked twice: it sits apart and looks different (an outline), so a thumb aiming at Later does not send it. */}
											<button className="pwa-button pwa-button-outline" disabled={busy} onClick={() => send("Done", () => settle(answer.mutateAsync({ item, answer: { kind: "done" } }), true))} type="button">
											Done
										</button>
									</>
								) : (
									<button className="pwa-button pwa-button-quiet" disabled={busy} onClick={() => settle(dismiss.mutateAsync(item))} type="button">
										Dismiss
									</button>
								)}
							</div>
						</>
					)}
				</div>
		</>
	);
}
