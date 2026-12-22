import { useRef, useState } from "react";
import type { StandItem } from "../../renderer/lib/stand-model";
import { describeError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { prepareImage, type PreparedImage } from "../lib/images";
import { useStandAction } from "../lib/queries";

type Pending = { label: string; run: () => void };

/** One Stand item, full screen: the choices as big buttons, a reply box, Done, Later, and the explanation. */
export function StandDetail({ item, onClose }: { item: StandItem; onClose: () => void }) {
	const { answer, keep, dismiss } = useStandAction();
	const [text, setText] = useState("");
	const [images, setImages] = useState<PreparedImage[]>([]);
	const [pending, setPending] = useState<Pending>();
	const [error, setError] = useState<string>();
	const [copied, setCopied] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const busy = answer.isPending || keep.isPending || dismiss.isPending;
	const waitsOnOthers = item.group === "others";
	const safeLink = /^https?:\/\//i.test(item.link) ? item.link : "";

	function settle<T>(request: Promise<T>) {
		setError(undefined);
		setPending(undefined);
		request.then(onClose, (failure: unknown) => setError(describeError(failure)));
	}
	// An item that asks for a second step shows it before anything is sent.
	function send(label: string, run: () => void) {
		if (item.confirm) setPending({ label, run });
		else run();
	}

	const sendReply = () => {
		const reply = text.trim();
		if (!reply && images.length === 0) return;
		send("your reply", () =>
			settle(answer.mutateAsync({ item, answer: { kind: "text", text: reply || "(photo)" }, attachments: images.map(({ mimeType, data }) => ({ mimeType, data })) })),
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
		<div aria-label={item.title} aria-modal="true" className="pwa-overlay" role="dialog">
			<header className="pwa-overlay-header">
				<button className="pwa-back" onClick={onClose} type="button">
					‹ Back
				</button>
				<span className="pwa-muted">{item.projectName || item.projectId}</span>
			</header>
			<div className="pwa-overlay-body">
				<h2>What you need to do</h2>
				<p className="pwa-detail-title">{item.title}</p>

				{!waitsOnOthers && item.options.length > 0 ? (
					<div className="pwa-options">
						{item.options.map((option, index) => (
							<button
								className={`pwa-button pwa-button-big ${option.recommended ? "pwa-button-primary" : "pwa-button-secondary"}`}
								disabled={busy}
								key={`${index}:${option.label}`}
								onClick={() => send(option.label, () => settle(answer.mutateAsync({ item, answer: { kind: "option", option: index } })))}
								type="button"
							>
								{option.label}
								{option.recommended ? <small>Recommended</small> : null}
							</button>
						))}
					</div>
				) : null}

				{item.command ? (
					<div className="pwa-command">
						<pre>{item.command}</pre>
						<button
							className="pwa-button pwa-button-secondary"
							onClick={() => void copyText(item.command).then((ok) => setCopied(ok))}
							type="button"
						>
							{copied ? "Copied" : "Copy command"}
						</button>
					</div>
				) : null}

				{safeLink ? (
					<a className="pwa-button pwa-button-secondary" href={safeLink} rel="noopener noreferrer" target="_blank">
						Open link
					</a>
				) : null}

				{!waitsOnOthers ? (
					<section className="pwa-reply">
						<label htmlFor="pwa-reply">Reply</label>
						<textarea id="pwa-reply" onChange={(event) => setText(event.target.value)} placeholder="Write your answer" rows={4} value={text} />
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
								Attach photo
							</button>
							<button className="pwa-button pwa-button-primary" disabled={busy || (!text.trim() && images.length === 0)} onClick={sendReply} type="button">
								Send reply
							</button>
						</div>
					</section>
				) : null}

				{pending ? (
					<div className="pwa-confirm" role="alertdialog" aria-label="Confirm">
						<p>Send {pending.label}?</p>
						<div className="pwa-row">
							<button className="pwa-button pwa-button-quiet" onClick={() => setPending(undefined)} type="button">
								Cancel
							</button>
							<button className="pwa-button pwa-button-primary" disabled={busy} onClick={pending.run} type="button">
								Confirm
							</button>
						</div>
					</div>
				) : null}

				{error ? <p className="pwa-error" role="alert">{error}</p> : null}

				<div className="pwa-row">
					{!waitsOnOthers ? (
						<button className="pwa-button pwa-button-secondary" disabled={busy} onClick={() => send("Done", () => settle(answer.mutateAsync({ item, answer: { kind: "done" } })))} type="button">
							Done
						</button>
					) : null}
					{!waitsOnOthers ? (
						<button className="pwa-button pwa-button-secondary" disabled={busy} onClick={() => settle(keep.mutateAsync(item))} type="button">
							Later
						</button>
					) : (
						<button className="pwa-button pwa-button-secondary" disabled={busy} onClick={() => settle(dismiss.mutateAsync(item))} type="button">
							Dismiss
						</button>
					)}
				</div>

				{item.detail ? (
					<section className="pwa-explanation">
						<h3>Explanation</h3>
						<p>{item.detail}</p>
					</section>
				) : null}
			</div>
		</div>
	);
}
