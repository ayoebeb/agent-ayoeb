import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApi, describeError } from "./api";
import { disablePush, forgetPush, normalizeQuiet, pushNote, pushStateOf, readQuiet, saveQuiet, appUrl, DEFAULT_QUIET, type PushEnv } from "./web-push";
import { installPhone, type FakePhone } from "../test-push";

const env = (over: Partial<PushEnv> = {}): PushEnv => ({ standalone: true, ios: true, supported: true, permission: "default", ...over });

describe("wat de schakelaar laat zien", () => {
	it("iPhone in een browsertabblad: eerst op het beginscherm zetten", () => {
		expect(pushStateOf(env({ standalone: false, supported: false }), false)).toBe("not-installed");
		expect(pushStateOf(env({ standalone: false, permission: "denied" }), true)).toBe("not-installed");
	});

	it("een browser zonder meldingen", () => {
		expect(pushStateOf(env({ supported: false }), false)).toBe("unsupported");
	});

	it("geblokkeerd in de instellingen van de telefoon, ook met een oud abonnement", () => {
		expect(pushStateOf(env({ permission: "denied" }), false)).toBe("blocked");
		expect(pushStateOf(env({ permission: "denied" }), true)).toBe("blocked");
	});

	it("aan alleen met toestemming én een abonnement", () => {
		expect(pushStateOf(env({ permission: "granted" }), true)).toBe("on");
		expect(pushStateOf(env({ permission: "granted" }), false)).toBe("off");
		expect(pushStateOf(env({ permission: "default" }), true)).toBe("off");
	});

	it("een Android-telefoon of computer hoeft niet op het beginscherm", () => {
		expect(pushStateOf(env({ ios: false, standalone: false, permission: "granted" }), true)).toBe("on");
	});

	it("elke toestand heeft een eigen gewone zin, zonder jargon", () => {
		const notes = (["unsupported", "not-installed", "blocked", "off", "on"] as const).map(pushNote);
		expect(new Set(notes).size).toBe(5);
		for (const note of notes) expect(note).not.toMatch(/push|VAPID|subscription|service worker/i);
		expect(pushNote("not-installed")).toMatch(/beginscherm/);
		expect(pushNote("blocked")).toMatch(/instellingen/);
	});
});

describe("stille uren", () => {
	it("beginnen op 23:00 tot 07:30", () => {
		expect(readQuiet({ getItem: () => null })).toEqual({ from: "23:00", to: "07:30" });
		expect(DEFAULT_QUIET).toEqual({ from: "23:00", to: "07:30" });
	});

	it("onthouden wat je koos, ook 'geen'", () => {
		const store = new Map<string, string>();
		const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
		saveQuiet({ from: "22:00", to: "08:00" }, storage);
		expect(readQuiet(storage)).toEqual({ from: "22:00", to: "08:00" });
		saveQuiet({ from: "", to: "" }, storage);
		expect(readQuiet(storage)).toEqual({ from: "", to: "" });
	});

	it("een kapotte of onmogelijke waarde telt als niets gekozen", () => {
		expect(readQuiet({ getItem: () => "niet json" })).toEqual(DEFAULT_QUIET);
		expect(readQuiet({ getItem: () => JSON.stringify({ from: "25:00", to: "07:30" }) })).toEqual(DEFAULT_QUIET);
	});

	it("gaan alleen als beide tijden kloppen naar je pc", () => {
		expect(normalizeQuiet({ from: "22:00", to: "07:00" })).toEqual({ from: "22:00", to: "07:00" });
		expect(normalizeQuiet({ from: "22:00", to: "" })).toEqual({ from: "", to: "" });
		expect(normalizeQuiet({ from: "7:00", to: "22:00" })).toEqual({ from: "", to: "" });
	});
});

describe("het adres van de app", () => {
	it("eindigt op /m/ en houdt een voorvoegsel van een proxy", () => {
		expect(appUrl({ origin: "https://pc.example", pathname: "/m/" })).toBe("https://pc.example/m/");
		expect(appUrl({ origin: "https://pc.example", pathname: "/ayo/m/index.html" })).toBe("https://pc.example/ayo/m/");
	});
});

describe("wat je pc over meldingen zegt, in gewoon Nederlands", () => {
	const codes = ["WEBPUSH_INVALID_SUBSCRIPTION", "WEBPUSH_ENDPOINT_NOT_ALLOWED", "WEBPUSH_NOT_SUBSCRIBED", "WEBPUSH_USER_CLIENT_REQUIRED", "WEBPUSH_REMOVE"];

	it.each(codes)("%s wordt een korte zin zonder Engels", (code) => {
		const text = describeError(new ApiError(400, code, "This is the daemon's English sentence"));
		expect(text).not.toMatch(/This|subscri|phone is|push service/i);
		expect(text.length).toBeGreaterThan(20);
		expect(text.length).toBeLessThan(140);
	});

	it("een onbekende code houdt de zin van de pc", () => {
		expect(describeError(new ApiError(400, "SOMETHING_ELSE", "Gewone zin"))).toBe("Gewone zin");
	});
});

describe("uitschakelen", () => {
	let phone: FakePhone;
	afterEach(() => phone?.restore());
	const apiWith = (send: typeof fetch) => createApi("geheim12", { baseUrl: "https://pc.example", fetch: send });

	it("gaat door met uitzetten ook als je pc niet antwoordt", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		const subscription = phone.subscription!;
		await disablePush(apiWith(vi.fn(async () => Promise.reject(new TypeError("offline")))));
		expect(subscription.unsubscribe).toHaveBeenCalled();
	});

	it("uitloggen wacht niet eindeloos op een pc die niet antwoordt", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		const never = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
		const started = Date.now();
		await forgetPush(apiWith(never), 50);
		expect(Date.now() - started).toBeLessThan(1500);
	});

	it("zonder abonnement valt er niets te doen", async () => {
		phone = installPhone({ permission: "granted" });
		const send = vi.fn() as unknown as typeof fetch;
		await disablePush(apiWith(send));
		expect(send).not.toHaveBeenCalled();
	});
});
