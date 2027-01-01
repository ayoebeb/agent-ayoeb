import type { components } from "../../api/schema";
import { ApiError, PlainError, type Api } from "./api";

// Notifications on this phone. Ayo sends standard Web Push from the PC to the
// push service of the phone's maker; this file is the phone's half: asking
// permission (only from a tap), subscribing, telling the PC about it, and
// taking it back. The service worker (public/sw.js) shows what arrives.

type ConfigResponse = components["schemas"]["WebPushConfigResponse"];
type SubscribeRequest = components["schemas"]["WebPushSubscribeRequest"];
type TestResponse = components["schemas"]["WebPushTestResponse"];
type ViewingRequest = components["schemas"]["WebPushViewingRequest"];

/** What the switch shows. */
export type PushState = "unsupported" | "not-installed" | "blocked" | "off" | "on";

export type PushEnv = {
	/** Opened from the Home Screen icon (not in a browser tab). */
	standalone: boolean;
	/** An iPhone or iPad: there, notifications exist only for an app on the Home Screen. */
	ios: boolean;
	/** The browser has service workers, push and notifications. */
	supported: boolean;
	permission: NotificationPermission;
};

export function readPushEnv(): PushEnv {
	const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
	const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
	const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
	return { standalone, ios, supported, permission: "Notification" in window ? Notification.permission : "default" };
}

/** The state of the switch: what the phone allows, and whether it is subscribed. */
export function pushStateOf(env: PushEnv, subscribed: boolean): PushState {
	if (env.ios && !env.standalone) return "not-installed";
	if (!env.supported) return "unsupported";
	if (env.permission === "denied") return "blocked";
	return subscribed && env.permission === "granted" ? "on" : "off";
}

/** The plain sentence under the switch. */
export function pushNote(state: PushState): string {
	switch (state) {
		case "not-installed":
			return "Meldingen werken pas als Ayo op je beginscherm staat. Tik op Deel, kies Zet op beginscherm en open Ayo daarna vanaf het beginscherm.";
		case "unsupported":
			return "Deze telefoon of browser kan geen meldingen van Ayo tonen.";
		case "blocked":
			return "Meldingen staan uit in de instellingen van je telefoon. Zet ze daar aan voor Ayo en kom dan terug.";
		case "on":
			return "Aan. Ayo meldt het zodra er iets op je wacht.";
		default:
			return "Uit. Aan: Ayo meldt het zodra er iets op je wacht.";
	}
}

// Quiet hours live on the phone and are sent with the subscription, so the PC
// holds notifications back in this phone's own time.

export type QuietHours = { from: string; to: string };
export const DEFAULT_QUIET: QuietHours = { from: "23:00", to: "07:30" };
const QUIET_KEY = "ayo-quiet-hours";
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function readQuiet(storage: Pick<Storage, "getItem"> = localStorage): QuietHours {
	try {
		const raw = JSON.parse(storage.getItem(QUIET_KEY) ?? "null") as Partial<QuietHours> | null;
		if (raw && typeof raw.from === "string" && typeof raw.to === "string") {
			if (raw.from === "" && raw.to === "") return { from: "", to: "" };
			if (TIME.test(raw.from) && TIME.test(raw.to)) return { from: raw.from, to: raw.to };
		}
	} catch {
		// A broken value is the same as none.
	}
	return DEFAULT_QUIET;
}

export function saveQuiet(quiet: QuietHours, storage: Pick<Storage, "setItem"> = localStorage): void {
	try {
		storage.setItem(QUIET_KEY, JSON.stringify(quiet));
	} catch {
		// Private mode: the hours then hold until the app closes.
	}
}

/** Both times, or neither: one without the other is no quiet hours. */
export function normalizeQuiet(quiet: QuietHours): QuietHours {
	return TIME.test(quiet.from) && TIME.test(quiet.to) ? quiet : { from: "", to: "" };
}

/** The address of this app (ends in /m/), which a notification opens. */
export function appUrl(location: Pick<Location, "origin" | "pathname"> = window.location): string {
	const at = location.pathname.indexOf("/m/");
	return location.origin + (at >= 0 ? location.pathname.slice(0, at + 3) : "/m/");
}

function bytesFromBase64Url(value: string): Uint8Array<ArrayBuffer> {
	const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
	const raw = atob(padded);
	const out = new Uint8Array(new ArrayBuffer(raw.length));
	for (let index = 0; index < raw.length; index++) out[index] = raw.charCodeAt(index);
	return out;
}

const sameBytes = (a: ArrayBuffer | null | undefined, b: Uint8Array): boolean => {
	if (!a) return false;
	const left = new Uint8Array(a);
	return left.length === b.length && left.every((byte, index) => byte === b[index]);
};

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
	if (!("serviceWorker" in navigator)) return undefined;
	// `ready` waits for a worker forever when none was registered (a private tab); do not hang the switch on it.
	return Promise.race([navigator.serviceWorker.ready, new Promise<undefined>((resolve) => setTimeout(resolve, 4000))]);
}

async function currentSubscription(): Promise<PushSubscription | null> {
	const reg = await registration();
	return reg ? reg.pushManager.getSubscription() : null;
}

/** Reads what the phone allows and whether this phone is subscribed. */
export async function readPushState(): Promise<PushState> {
	const env = readPushEnv();
	const early = pushStateOf(env, false);
	if (early !== "off") return early;
	return pushStateOf(env, (await currentSubscription()) !== null);
}

async function announce(api: Api, subscription: PushSubscription, quiet: QuietHours): Promise<void> {
	const json = subscription.toJSON();
	const hours = normalizeQuiet(quiet);
	const body: SubscribeRequest = {
		endpoint: subscription.endpoint,
		keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
		appUrl: appUrl(),
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
		quietFrom: hours.from,
		quietTo: hours.to,
	};
	await api.post("/api/v1/webpush/subscription", body);
}

/**
 * Turns notifications on. Call it straight from a tap: the phone only shows its
 * permission question for a tap, and only if nothing is awaited before it.
 */
export async function enablePush(api: Api, quiet: QuietHours): Promise<void> {
	const permission = await Notification.requestPermission();
	if (permission !== "granted") {
		throw new PlainError(permission === "denied" ? pushNote("blocked") : "Je hebt geen toestemming gegeven, dus er zijn geen meldingen aangezet.");
	}
	const config = await api.get<ConfigResponse>("/api/v1/webpush/config");
	if (!config.available || !config.publicKey) throw new PlainError("Je pc kan nog geen meldingen sturen. Werk Ayo bij op je pc.");
	const reg = await registration();
	if (!reg) throw new PlainError("Ayo kan op deze telefoon nog geen meldingen aanzetten. Sluit Ayo en open het opnieuw.");
	const key = bytesFromBase64Url(config.publicKey);
	let subscription = await reg.pushManager.getSubscription();
	// A subscription made for another key (the PC got new keys) cannot receive anything any more.
	if (subscription && !sameBytes(subscription.options.applicationServerKey, key)) {
		await subscription.unsubscribe();
		subscription = null;
	}
	const fresh = subscription === null;
	subscription ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
	try {
		await announce(api, subscription, quiet);
	} catch (error) {
		// The PC knows nothing of this phone, so it must not look switched on: undo the new subscription.
		if (fresh) await subscription.unsubscribe().catch(() => undefined);
		throw error;
	}
}

/** Tells the PC again about this phone: new quiet hours, a changed time zone, or a PC that lost it. Does nothing when notifications are off. */
export async function syncPush(api: Api, quiet: QuietHours): Promise<void> {
	if ((await readPushState()) !== "on") return;
	const subscription = await currentSubscription();
	if (subscription) await announce(api, subscription, quiet);
}

/** Takes this phone off the PC's list and ends the subscription here. A PC that cannot be reached does not stop the phone from turning it off. */
export async function disablePush(api: Api): Promise<void> {
	const subscription = await currentSubscription();
	if (!subscription) return;
	try {
		await api.post("/api/v1/webpush/subscription/remove", { endpoint: subscription.endpoint });
	} catch {
		// The PC drops a subscription that no longer exists the first time it tries to send to it.
	}
	await subscription.unsubscribe();
}

/** Logging out: the same, but never waits long for a PC that does not answer. */
export async function forgetPush(api: Api, patienceMs = 3000): Promise<void> {
	try {
		await Promise.race([disablePush(api), new Promise<void>((resolve) => setTimeout(resolve, patienceMs))]);
	} catch {
		// Logging out always goes on.
	}
}

export type TestOutcome = "delivered" | "gone" | "failed";

export async function sendTestPush(api: Api, quiet: QuietHours = readQuiet()): Promise<TestOutcome> {
	const subscription = await currentSubscription();
	if (!subscription) return "gone";
	const send = () => api.post<TestResponse>("/api/v1/webpush/test", { endpoint: subscription.endpoint });
	try {
		return (await send()).outcome;
	} catch (error) {
		// A PC that lost this phone (a new data folder, an old list): tell it again by ourselves, once, and try again.
		if (!(error instanceof ApiError) || error.code !== "WEBPUSH_NOT_SUBSCRIBED") throw error;
		await announce(api, subscription, quiet);
		return (await send()).outcome;
	}
}

export function testOutcomeNote(outcome: TestOutcome): string {
	if (outcome === "delivered") return "De proefmelding is verstuurd. Zie je hem niet? Kijk bij Focus of Niet storen.";
	if (outcome === "gone") return "Deze telefoon staat niet meer op de lijst van je pc. Zet meldingen uit en weer aan.";
	return "De proefmelding kwam niet aan. Probeer het straks opnieuw.";
}

/** Which card is open on this phone, so the PC does not announce what the owner is looking at. An empty id says no card is open. */
export async function reportViewing(api: Api, view: { kind: NonNullable<ViewingRequest["kind"]>; projectId: string; id: string } | undefined): Promise<void> {
	const subscription = await currentSubscription();
	if (!subscription) return;
	const body: ViewingRequest = view ? { endpoint: subscription.endpoint, ...view } : { endpoint: subscription.endpoint, id: "" };
	await api.post("/api/v1/webpush/viewing", body);
}

/** The number on the app icon: what waits on the owner. Only shown where notifications are allowed. */
export function setIconBadge(count: number): void {
	if (!("Notification" in window) || Notification.permission !== "granted") return;
	const nav = navigator as Navigator & { setAppBadge?: (count?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
	const done = count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.();
	void done?.catch(() => undefined);
}
