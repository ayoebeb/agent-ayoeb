import { useEffect, useRef } from "react";
import { parseCardLink, withoutCardLink, type CardLink } from "./card-link";
import { useAppSession } from "./session-context";
import { readQuiet, reportViewing, setIconBadge, syncPush } from "./web-push";

const VIEWING_EVERY_MS = 60_000;

/**
 * What the app does for notifications while it runs: opens the card a tapped
 * notification is about (from the address after a cold start, or from the
 * service worker's message when the app was already open), keeps the PC's
 * record of this phone current, and keeps the number on the app icon equal to
 * what the Voor jou tab counts.
 */
export function useNotifications({ open, count, counted }: { open: (link: CardLink) => void; count: number; counted: boolean }): void {
	const { api } = useAppSession();
	const openRef = useRef(open);
	openRef.current = open;

	useEffect(() => {
		const link = parseCardLink(window.location.search);
		if (!link) return;
		// Once opened, the address goes back to the plain app, so a reload does not open the card again.
		window.history.replaceState(window.history.state, "", withoutCardLink(window.location.href));
		openRef.current(link);
	}, []);

	useEffect(() => {
		if (!("serviceWorker" in navigator)) return;
		const onMessage = (event: MessageEvent) => {
			const data = event.data as { type?: unknown; search?: unknown } | null;
			if (data?.type !== "open-card") return;
			const link = parseCardLink(typeof data.search === "string" ? data.search : "");
			if (link) openRef.current(link);
		};
		const worker = navigator.serviceWorker;
		worker.addEventListener("message", onMessage);
		return () => worker.removeEventListener("message", onMessage);
	}, []);

	useEffect(() => {
		void syncPush(api, readQuiet()).catch(() => undefined);
	}, [api]);

	useEffect(() => {
		if (counted) setIconBadge(count);
	}, [count, counted]);
}

/**
 * While one card is open and the app is in front, tells the PC, so it does not
 * announce what the owner is already looking at. It repeats every minute (the
 * PC forgets a card after two) and says "none" when the card closes or the app
 * goes to the background.
 */
export function useReportViewing(view: { kind: string; projectId: string; id: string } | undefined): void {
	const { api } = useAppSession();
	const kind = view?.kind;
	const projectId = view?.projectId;
	const id = view?.id;
	useEffect(() => {
		if (!kind || !projectId || !id) return;
		const send = (open: boolean) => {
			const target = open ? ({ kind, projectId, id } as Parameters<typeof reportViewing>[1]) : undefined;
			void reportViewing(api, target).catch(() => undefined);
		};
		const tick = () => send(document.visibilityState === "visible");
		tick();
		const timer = window.setInterval(tick, VIEWING_EVERY_MS);
		document.addEventListener("visibilitychange", tick);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
			send(false);
		};
	}, [api, kind, projectId, id]);
}
