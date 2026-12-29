import { hideToast, useToast } from "../lib/toast";

/** De ene melding onderaan, boven de tabbalk. Een melding met een knop ("Ongedaan maken") laat die knop 5 seconden staan. */
export function ToastHost() {
	const toast = useToast();
	return (
		<div aria-live="polite" className="pwa-ts" data-error={toast?.tone === "error" || undefined} hidden={!toast} role="status">
			{toast ? (
				<>
					<span>{toast.text}</span>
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
				</>
			) : null}
		</div>
	);
}
