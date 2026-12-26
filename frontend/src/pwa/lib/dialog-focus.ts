import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** The controls inside `root` a person can reach with Tab, in page order. */
export function focusableIn(root: HTMLElement): HTMLElement[] {
	return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hidden && el.getAttribute("aria-hidden") !== "true" && !el.closest("[hidden]"));
}

/**
 * What a dialog (a sheet, a full-screen chat) owes the person who cannot see it
 * arrive: focus moves into it, Tab stays inside it, Escape closes it, and when it
 * is gone focus goes back to the control that opened it.
 *
 * Focus lands on the dialog itself, never on a field: a field would raise the
 * keyboard on a phone before anyone asked for it. Dialogs open inside one another
 * (a sheet over a chat), so only the innermost one answers a key.
 */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, onEscape: () => void) {
	const escape = useRef(onEscape);
	escape.current = onEscape;
	useEffect(() => {
		const dialog = ref.current;
		if (!dialog) return;
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (!dialog.hasAttribute("tabindex")) dialog.setAttribute("tabindex", "-1");
		dialog.focus({ preventScroll: true });

		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			if (event.key === "Escape") {
				event.preventDefault();
				escape.current();
				return;
			}
			if (event.key !== "Tab") return;
			const items = focusableIn(dialog);
			if (items.length === 0) {
				event.preventDefault();
				return;
			}
			const first = items[0];
			const last = items[items.length - 1];
			const active = document.activeElement;
			if (event.shiftKey && (active === first || active === dialog)) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && active === last) {
				event.preventDefault();
				first.focus();
			}
		};
		dialog.addEventListener("keydown", onKey);
		return () => {
			dialog.removeEventListener("keydown", onKey);
			// Back to the opener, unless it left too or focus already went somewhere on purpose.
			const keptFocus = dialog.contains(document.activeElement) || document.activeElement === document.body || document.activeElement === null;
			if (keptFocus && opener && opener.isConnected) opener.focus({ preventScroll: true });
		};
	}, [ref]);
}
