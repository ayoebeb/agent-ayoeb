import { useRef } from "react";
import { PhotoPicker, Thumbs } from "../components/Photos";
import { ApiError, describeError } from "../lib/api";
import { CAPTURE_DRAFT_KEY, useAssistantCapture } from "../lib/assistant";
import { useDraft } from "../lib/drafts";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";
import { pasteImages, usePhotos } from "../lib/use-photos";

/** Wat er misging, in gewone woorden. Je tekst en je foto's blijven staan, dus er is niets kwijt. */
function failureLine(failure: unknown): string {
	if (failure instanceof ApiError && (failure.isOffline || failure.isUnauthorized || failure.isLockedOut)) return `${describeError(failure)} Je tekst blijft hier staan.`;
	return "Doorgeven is niet gelukt. Je tekst blijft hier staan; probeer het zo nog eens.";
}

/**
 * Iets snel doorgeven: typ het (of dicteer het met de microfoon van je toetsenbord), of neem een foto.
 * Je assistent zet het bij het juiste project. Wat je schrijft blijft bewaard tot het is aangekomen.
 * Staat je pc uit, dan staat er dat er niets is doorgegeven en blijft alles hier.
 */
export function AssistentCapture() {
	const draft = useDraft(CAPTURE_DRAFT_KEY);
	const photos = usePhotos(CAPTURE_DRAFT_KEY);
	const capture = useAssistantCapture();
	const { online } = useReach();
	const box = useRef<HTMLTextAreaElement>(null);
	const empty = !draft.text.trim() && photos.photos.length === 0;

	function send() {
		if (empty) return box.current?.focus();
		if (capture.isPending) return;
		if (!online) return showToast(`${NOT_REACHABLE} Je tekst blijft hier staan.`, { tone: "error" });
		const text = draft.text.trim();
		const attachments = photos.photos.map(({ mimeType, data }) => ({ mimeType, data }));
		// Het vak loopt leeg terwijl het onderweg is; de bewaarde tekst gaat pas weg als het is aangekomen.
		draft.park();
		capture.mutate(
			{ text, attachments },
			{
				onSuccess: () => {
					draft.finish(text);
					photos.clear();
					showToast("Doorgegeven aan je assistent");
				},
				onError: (failure) => {
					draft.restore(text);
					showToast(failureLine(failure), { tone: "error" });
				},
			},
		);
	}

	return (
		<form
			className="pwa-gr pwa-card"
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
		>
			<label htmlFor="pwa-capture">
				<b>Iets doorgeven</b>
			</label>
			<textarea
				id="pwa-capture"
				onChange={(event) => draft.change(event.target.value)}
				onPaste={(event) => pasteImages(event, photos.add)}
				placeholder="Typ of dicteer wat je kwijt wilt"
				ref={box}
				value={draft.text}
			/>
			<Thumbs items={photos.photos} onRemove={photos.remove} />
			{photos.error ? (
				<p className="pwa-msg-err" role="alert">
					{photos.error}
				</p>
			) : null}
			<div className="pwa-ops">
				<PhotoPicker label="Foto nemen of kiezen" onFiles={(files) => void photos.add(files)} />
				<button className="pwa-bt" data-p disabled={capture.isPending} type="submit">
					Geef door
				</button>
			</div>
			<p className="pwa-small">Je assistent zet het bij het juiste project. Hij vraagt alleen iets als hij het echt niet weet.</p>
		</form>
	);
}
