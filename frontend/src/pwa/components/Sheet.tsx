import type { FormEventHandler, ReactNode, RefObject } from "react";
import { useBackToClose } from "../lib/back";
import { usePanel } from "../lib/panel";

/**
 * A card over a dimmed screen. It slides up, follows a finger pulling it down
 * (with speed, and a rubber band when pulled up), and slides away on Close, on
 * a tap outside and on the phone's back gesture. Content gets `close` to leave
 * the same way from its own buttons.
 */
export function Sheet({
	label,
	className = "",
	as = "div",
	history = false,
	onClose,
	onSubmit,
	children,
}: {
	label: string;
	className?: string;
	/** A sheet that is a form submits like one. */
	as?: "div" | "form";
	/** Whether the phone's back gesture closes it. Sheets whose screen already does this say no. */
	history?: boolean;
	onClose: () => void;
	onSubmit?: FormEventHandler<HTMLElement>;
	children: ReactNode | ((close: () => void) => ReactNode);
}) {
	const panel = usePanel({ kind: "sheet", onClose });
	useBackToClose(history, panel.closeFromHistory);
	const Panel = as;
	return (
		<div className="pwa-sheet-backdrop" onClick={panel.close} role="presentation">
			<div aria-hidden="true" className="pwa-sheet-dim" ref={panel.scrimRef as RefObject<HTMLDivElement>} />
			<Panel
				aria-label={label}
				aria-modal="true"
				className={`pwa-sheet ${className}`.trim()}
				onClick={(event: { stopPropagation: () => void }) => event.stopPropagation()}
				onSubmit={onSubmit as FormEventHandler<HTMLDivElement> & FormEventHandler<HTMLFormElement>}
				ref={panel.panelRef as RefObject<HTMLDivElement & HTMLFormElement>}
				role="dialog"
			>
				{typeof children === "function" ? children(panel.close) : children}
			</Panel>
		</div>
	);
}
