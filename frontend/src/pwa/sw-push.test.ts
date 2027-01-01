import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

// The service worker is a plain script, so it is run here in a sandbox with a
// fake worker scope: what it shows for a push, where a tap goes, and that it
// never keeps anything from the daemon's API.

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "public/sw.js"), "utf8");
const SCOPE = "https://pc.example/m/";

type Handler = (event: unknown) => void;

function boot(options: { windows?: { url: string; postMessage: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> }[]; badge?: boolean } = {}) {
	const handlers = new Map<string, Handler>();
	const shown: { title: string; options: Record<string, unknown> }[] = [];
	const badge: (number | "clear")[] = [];
	const opened: string[] = [];
	const self = {
		registration: {
			scope: SCOPE,
			showNotification: vi.fn(async (title: string, shownOptions: Record<string, unknown>) => void shown.push({ title, options: shownOptions })),
		},
		location: new URL("https://pc.example/m/sw.js"),
		addEventListener: (type: string, handler: Handler) => void handlers.set(type, handler),
		clients: { matchAll: vi.fn(async () => options.windows ?? []), openWindow: vi.fn(async (url: string) => void opened.push(url)), claim: vi.fn() },
		navigator:
			options.badge === false
				? {}
				: { setAppBadge: vi.fn(async (count: number) => void badge.push(count)), clearAppBadge: vi.fn(async () => void badge.push("clear")) },
	};
	runInNewContext(source, { self, URL, Promise, Response, caches: {}, fetch: vi.fn(), Number, String });
	return { self, handlers, shown, badge, opened };
}

function push(world: ReturnType<typeof boot>, data: string | undefined) {
	const waits: Promise<unknown>[] = [];
	world.handlers.get("push")!({ data: data === undefined ? null : { json: () => JSON.parse(data) }, waitUntil: (work: Promise<unknown>) => waits.push(work) });
	return Promise.all(waits);
}

describe("een melding van je pc", () => {
	it("toont de titel en tekst, met dezelfde tag voor hetzelfde ding", async () => {
		const world = boot();
		await push(world, JSON.stringify({ web_push: 8030, notification: { title: "Kassa", body: "Welke provider?", navigate: `${SCOPE}?kaart=item&p=kas&i=q1`, tag: "item|kas|q1", app_badge: "2" } }));

		expect(world.shown).toHaveLength(1);
		expect(world.shown[0]?.title).toBe("Kassa");
		expect(world.shown[0]?.options).toMatchObject({ body: "Welke provider?", tag: "item|kas|q1", data: { navigate: `${SCOPE}?kaart=item&p=kas&i=q1` } });
		expect(world.badge).toEqual([2]);
	});

	it("zet het getal op het icoon, en haalt het weg bij nul", async () => {
		const world = boot();
		await push(world, JSON.stringify({ notification: { title: "Ayo", body: "x", app_badge: "0" } }));
		expect(world.badge).toEqual(["clear"]);
	});

	it("toont altijd iets, ook als het bericht niet te lezen is (anders verliest de telefoon het abonnement)", async () => {
		const world = boot();
		await push(world, undefined);
		await push(world, "{kapot");
		expect(world.shown.map((note) => note.title)).toEqual(["Ayo", "Ayo"]);
		expect(world.shown[0]?.options.body).toBe("Er wacht iets op je.");
	});

	it("werkt ook op een telefoon zonder icoon-getal", async () => {
		const world = boot({ badge: false });
		await push(world, JSON.stringify({ notification: { title: "Ayo", body: "x", app_badge: "3" } }));
		expect(world.shown).toHaveLength(1);
	});

	it("laat een adres buiten de app vallen terug op de app zelf", async () => {
		const world = boot();
		await push(world, JSON.stringify({ notification: { title: "Ayo", body: "x", navigate: "https://elders.example/phish" } }));
		await push(world, JSON.stringify({ notification: { title: "Ayo", body: "x", navigate: "https://pc.example/api/v1/stand" } }));
		expect(world.shown.map((note) => (note.options.data as { navigate: string }).navigate)).toEqual([SCOPE, SCOPE]);
	});
});

describe("een melding aantikken", () => {
	const tap = (world: ReturnType<typeof boot>, navigate: string) => {
		const waits: Promise<unknown>[] = [];
		const close = vi.fn();
		world.handlers.get("notificationclick")!({ notification: { close, data: { navigate } }, waitUntil: (work: Promise<unknown>) => waits.push(work) });
		return Promise.all(waits).then(() => close);
	};

	it("opent de app op die kaart als de app dicht was", async () => {
		const world = boot();
		const close = await tap(world, `${SCOPE}?kaart=item&p=kas&i=q1`);
		expect(close).toHaveBeenCalled();
		expect(world.opened).toEqual([`${SCOPE}?kaart=item&p=kas&i=q1`]);
	});

	it("vertelt een open app welke kaart, en haalt hem naar voren zonder te herladen", async () => {
		const open = { url: `${SCOPE}`, postMessage: vi.fn(), focus: vi.fn(async () => undefined) };
		const world = boot({ windows: [open] });
		await tap(world, `${SCOPE}?kaart=item&p=kas&i=q1`);
		expect(open.postMessage).toHaveBeenCalledWith({ type: "open-card", search: "?kaart=item&p=kas&i=q1" });
		expect(open.focus).toHaveBeenCalled();
		expect(world.opened).toEqual([]);
	});

	it("gebruikt een venster van een andere site niet", async () => {
		const other = { url: "https://pc.example/ander/", postMessage: vi.fn(), focus: vi.fn() };
		const world = boot({ windows: [other] });
		await tap(world, SCOPE);
		expect(other.postMessage).not.toHaveBeenCalled();
		expect(world.opened).toEqual([SCOPE]);
	});
});

describe("de regels van de service worker", () => {
	it("slaat nog steeds niets uit /api/ op, en bewaart niets van een melding", () => {
		expect(source).toContain('url.pathname.startsWith("/api/")');
		expect(source).toContain('request.method !== "GET"');
		// Alleen het eigen schilletje gaat in de cache; een melding komt nergens in.
		expect(source.match(/cache\.put|cache\.add/g)?.length).toBe(2);
		const pushPart = source.slice(source.indexOf('addEventListener("push"'));
		expect(pushPart).not.toMatch(/caches|fetch\(|indexedDB|localStorage/);
	});
});
