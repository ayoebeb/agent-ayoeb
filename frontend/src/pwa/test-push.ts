import { vi } from "vitest";

// A phone for the notification tests: the permission, the push manager, the
// service worker and the app badge, all in memory. Nothing here talks to a real
// push service.

export const ENDPOINT = "https://web.push.apple.com/test-subscription";
/** The PC's public key as bytes (65 of them, like a real one) and as the PC sends it. */
export const SERVER_KEY = Uint8Array.from({ length: 65 }, (_, index) => (index === 0 ? 4 : index));
export const SERVER_KEY_TEXT = btoa(String.fromCharCode(...SERVER_KEY)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export type FakeSubscription = {
	endpoint: string;
	options: { applicationServerKey: ArrayBuffer };
	toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
	unsubscribe: ReturnType<typeof vi.fn>;
};

export type FakePhone = {
	permission: NotificationPermission;
	/** What the person answers when asked for permission. */
	answer: NotificationPermission;
	subscription: FakeSubscription | null;
	asked: number;
	subscribeCalls: { userVisibleOnly?: boolean; applicationServerKey?: BufferSource }[];
	badge: (number | "clear")[];
	/** Listeners the app put on the service worker container (for "message"). */
	workerListeners: ((event: MessageEvent) => void)[];
	restore: () => void;
};

type Options = { permission?: NotificationPermission; answer?: NotificationPermission; installed?: boolean; ios?: boolean; subscribed?: boolean; serverKey?: Uint8Array };

const define = (target: object, name: string, value: unknown) => Object.defineProperty(target, name, { value, configurable: true, writable: true });

export function installPhone(options: Options = {}): FakePhone {
	const phone: FakePhone = {
		permission: options.permission ?? "default",
		answer: options.answer ?? "granted",
		subscription: null,
		asked: 0,
		subscribeCalls: [],
		badge: [],
		workerListeners: [],
		restore: () => undefined,
	};
	const newSubscription = (key: Uint8Array): FakeSubscription => ({
		endpoint: ENDPOINT,
		options: { applicationServerKey: key.slice().buffer },
		toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: "cDI1NmRo", auth: "YXV0aA" } }),
		unsubscribe: vi.fn(async () => {
			phone.subscription = null;
			return true;
		}),
	});
	if (options.subscribed) phone.subscription = newSubscription(options.serverKey ?? SERVER_KEY);

	const pushManager = {
		getSubscription: async () => phone.subscription,
		subscribe: vi.fn(async (request: { userVisibleOnly?: boolean; applicationServerKey?: BufferSource }) => {
			phone.subscribeCalls.push(request);
			phone.subscription = newSubscription(new Uint8Array(request.applicationServerKey as ArrayBuffer));
			return phone.subscription;
		}),
	};
	class FakeNotification {
		static get permission() {
			return phone.permission;
		}
		static async requestPermission() {
			phone.asked += 1;
			phone.permission = phone.answer;
			return phone.permission;
		}
	}
	vi.stubGlobal("Notification", FakeNotification);
	vi.stubGlobal("PushManager", class {});
	define(navigator, "serviceWorker", {
		ready: Promise.resolve({ pushManager }),
		addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
			if (type === "message") phone.workerListeners.push(listener);
		},
		removeEventListener: (type: string, listener: (event: MessageEvent) => void) => {
			if (type === "message") phone.workerListeners = phone.workerListeners.filter((other) => other !== listener);
		},
	});
	define(navigator, "standalone", options.installed ?? true);
	define(navigator, "setAppBadge", vi.fn(async (count?: number) => void phone.badge.push(count ?? 0)));
	define(navigator, "clearAppBadge", vi.fn(async () => void phone.badge.push("clear")));
	const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(options.ios === false ? "Mozilla/5.0 (Linux; Android 15) Chrome/130" : "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) Mobile/15E148");
	phone.restore = () => {
		agent.mockRestore();
		for (const name of ["serviceWorker", "standalone", "setAppBadge", "clearAppBadge"]) Reflect.deleteProperty(navigator, name);
		vi.unstubAllGlobals();
	};
	return phone;
}
