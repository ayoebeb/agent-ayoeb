import type { FormEventHandler, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { useBackToClose } from "../lib/back";
import { usePanel } from "../lib/panel";

/**
 * Een blad van onder over een gedimd scherm. Het schuift omhoog, volgt je vinger als je het naar beneden
 * trekt (met je snelheid, en met een elastiekje als je het omhoog trekt) en gaat weg met Sluiten,
 * met een tik ernaast en met het terug-gebaar. De inhoud krijgt `close` om op dezelfde manier weg te gaan.
 */
export function Sheet({
	label,
	as = "div",
	onClose,
	onSubmit,
	children,
}: {
	label: string;
	/** Een blad met een formulier verstuurt als een formulier. */
	as?: "div" | "form";
	onClose: () => void;
	onSubmit?: FormEventHandler<HTMLElement>;
	children: ReactNode | ((close: () => void) => ReactNode);
}) {
	const panel = usePanel({ kind: "sheet", onClose });
	useBackToClose(true, panel.closeFromHistory);
	const Panel = as;
	// Bladen komen in één laag boven alles (de tabbalk en de schermen), niet in de kaart waar ze uit komen.
	const layer = typeof document === "undefined" ? null : document.getElementById("pwa-layer");
	const sheet = (
		<div className="pwa-shw" onClick={panel.close} role="presentation">
			<div aria-hidden="true" className="pwa-bd" ref={panel.scrimRef as RefObject<HTMLDivElement>} />
			<Panel
				aria-label={label}
				aria-modal="true"
				className="pwa-sh"
				onClick={(event: { stopPropagation: () => void }) => event.stopPropagation()}
				onSubmit={onSubmit as FormEventHandler<HTMLDivElement> & FormEventHandler<HTMLFormElement>}
				ref={panel.panelRef as RefObject<HTMLDivElement & HTMLFormElement>}
				role="dialog"
			>
				<div aria-hidden="true" className="pwa-gb" data-grab />
				<div className="pwa-sb">{typeof children === "function" ? children(panel.close) : children}</div>
			</Panel>
		</div>
	);
	return layer ? createPortal(sheet, layer) : sheet;
}
