import { useRef } from "react";
import { hideToast, useToast } from "../lib/toast";
import { Icon } from "./Icon";

const SWIPE_PX = 24;

/**
 * De ene melding, bovenaan: daar zit hij nooit over knoppen van een kaart of een blad.
 * Hij sluit met het kruisje of door omhoog te vegen. Een melding met een knop ("Ongedaan maken") laat die knop 5 seconden staan.
 */
export function ToastHost() {
	const toast = useToast();
	const start = useRef<number | undefined>(undefined);
	const box = useRef<HTMLDivElement>(null);
	return (
		<div
			aria-live="polite"
			className="pwa-ts"
			data-error={toast?.tone === "error" || undefined}
			hidden={!toast}
			onPointerCancel={() => {
				start.current = undefined;
				if (box.current) box.current.style.transform = "";
			}}
			onPointerDown={(event) => {
				if ((event.target as HTMLElement).closest("button")) return;
				start.current = event.clientY;
			}}
			onPointerMove={(event) => {
				if (start.current === undefined || !box.current) return;
				box.current.style.transform = `translateY(${Math.min(0, event.clientY - start.current)}px)`;
			}}
			onPointerUp={(event) => {
				const from = start.current;
				start.current = undefined;
				if (box.current) box.current.style.transform = "";
				if (from !== undefined && event.clientY - from < -SWIPE_PX) hideToast(toast?.id);
			}}
			ref={box}
			role="status"
		>
			{toast ? (
				<>
					{toast.spoken ? (
						<>
							<span aria-hidden="true">{toast.text}</span>
							<span className="pwa-sr-only">{toast.spoken}</span>
						</>
					) : (
						<span>{toast.text}</span>
					)}
					{toast.action ? (
						<button
							onClick={() => {
								const run = toast.action?.run;
								hideToast(toast.id);
								run?.();
							}}
							type="button"
						>
							{toast.action.label}
						</button>
					) : null}
					<button aria-label="Sluit de melding" className="pwa-ts-x" onClick={() => hideToast(toast.id)} type="button">
						<Icon name="close" small />
					</button>
				</>
			) : null}
		</div>
	);
}
