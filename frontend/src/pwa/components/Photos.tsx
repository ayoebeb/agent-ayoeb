import { useRef } from "react";
import { Icon } from "./Icon";

export type Thumb = { id: string; name: string; previewUrl?: string };

/** De gekozen foto's als blokjes, elk met een kruisje van 44 punten. Een bestand zonder voorbeeld toont zijn naam. */
export function Thumbs({ items, onRemove }: { items: Thumb[]; onRemove: (id: string) => void }) {
	return (
		<ul aria-label="Foto's en bestanden" className="pwa-th">
			{items.map((item, index) => (
				<li key={item.id}>
					{item.previewUrl ? <img alt={`Foto ${index + 1}`} src={item.previewUrl} /> : <span className="pwa-th-file">{item.name}</span>}
					<button aria-label={`${item.previewUrl ? `Foto ${index + 1}` : item.name} verwijderen`} onClick={() => onRemove(item.id)} type="button" />
				</li>
			))}
		</ul>
	);
}

/** Verborgen bestandskiezer met een knop. De iPhone biedt zelf "Maak foto", "Fotobibliotheek" en "Kies bestand" aan. */
export function PhotoPicker({ onFiles, label = "Foto toevoegen", accept = "image/*", multiple = true, openRef, children }: { onFiles: (files: File[]) => void; label?: string; accept?: string; multiple?: boolean; /** Geeft een ander deel van het scherm de kiezer te openen (een voorbeeld dat "Maak een foto" zegt). */ openRef?: { current: (() => void) | null }; children?: (open: () => void) => React.ReactNode }) {
	const input = useRef<HTMLInputElement>(null);
	const open = () => input.current?.click();
	if (openRef) openRef.current = open;
	return (
		<>
			<input
				accept={accept}
				aria-label={label}
				hidden
				multiple={multiple}
				onChange={(event) => {
					onFiles([...(event.target.files ?? [])]);
					event.target.value = "";
				}}
				ref={input}
				type="file"
			/>
			{children ? (
				children(open)
			) : (
				<button className="pwa-fb" onClick={open} type="button">
					<Icon name="camera" />
					{label}
				</button>
			)}
		</>
	);
}
