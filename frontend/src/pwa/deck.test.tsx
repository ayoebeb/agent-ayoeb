import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { flushHeld, holdSend } from "./lib/undo-send";
import { LOCAL } from "./lib/queries";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, message, renderApp, snapshot, standItem, type Call } from "./test-pc";

cleanPhone();

// Doorlopen: de kaarten die wachten, één voor één, met een veeg naar rechts (doen) of links (volgende keer).

const NEWEST = "2026-12-22T10:00:00Z";
const OLDER = "2026-12-22T09:00:00Z";
const card = (over: Record<string, unknown> = {}) =>
	standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "q1", title: "Welke provider?", updatedAt: NEWEST, options: [{ label: "Mollie", recommended: true }, { label: "Stripe" }], ...over });
const filler = (over: Record<string, unknown> = {}) => card({ id: "f1", title: "Een andere vraag", updatedAt: OLDER, ...over });
const stand = (items: unknown[], auto: unknown[] = []) => ({ ...baseRoutes, "GET /api/v1/stand": { items, auto } });
const answerPath = (id: string) => `/api/v1/stand/projects/kas/items/${id}/answer`;
const keepPath = (id: string) => `/api/v1/stand/projects/kas/items/${id}/keep`;
const posts = (calls: Call[], path: string) => calls.filter((call) => call.method === "POST" && call.path === path);
const systemAsk = (over: Record<string, unknown> = {}) => ({
	kind: "orchestrator_input", group: "you", projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", key: "k1", title: "Mag de agent doorgaan?", detail: "Hij wil een bestand wissen.", who: "kas-orch", status: "needs_input", since: NEWEST, ...over,
});

/** Een aanraking op een element, met een vaste tijd: de test hangt niet af van hoe snel hij zelf loopt. */
function touch(target: Element, type: "touchstart" | "touchmove" | "touchend" | "touchcancel", x: number, y: number, time: number) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }] });
	Object.defineProperty(event, "timeStamp", { value: time });
	act(() => void target.dispatchEvent(event));
	return event;
}

/** Een veeg met een vaste snelheid. `stepMs` groot = langzaam, klein = een worp. */
function swipe(target: Element, fromX: number, toX: number, { y = 300, stepMs = 12, steps = 8, end = true }: { y?: number; stepMs?: number; steps?: number; end?: boolean } = {}) {
	touch(target, "touchstart", fromX, y, 0);
	for (let i = 1; i <= steps; i++) touch(target, "touchmove", fromX + ((toX - fromX) * i) / steps, y, i * stepMs);
	if (end) touch(target, "touchend", toX, y, steps * stepMs + 5);
}

/** Wat naar de pc ging dat iets met een kaart doet (een melding dat je kijkt telt niet). */
const sent = (calls: Call[]) => calls.filter((call) => call.method === "POST" && /\/items\/[^/]+\/(answer|keep|dismiss)$/.test(call.path));
/** De bovenste pagina: wat eronder ligt (Voor jou, de stapel) heeft dezelfde knoppen en telt hier niet. */
const page = () => within(Array.from(document.querySelectorAll<HTMLElement>('section[role="dialog"]')).at(-1)!);
const top = () => document.querySelector<HTMLElement>("[data-active]")!;
const named = (text: RegExp | string) => screen.findByRole("group", { name: text });

async function openDeck() {
	await userEvent.click(await screen.findByRole("button", { name: /Loop ze door/ }));
	return await screen.findByRole("dialog", { name: "Doorlopen" });
}

describe("Doorlopen openen", () => {
	it("biedt de knop pas aan als er twee of meer kaarten wachten, met het aantal", async () => {
		signedIn();
		fakePc(stand([card()]));
		const view = renderApp();
		await screen.findByRole("heading", { name: "Welke provider?" });
		expect(screen.queryByRole("button", { name: /Loop ze door/ })).toBeNull();
		view.unmount();

		fakePc(stand([card(), filler(), filler({ id: "f2", title: "Nog één" })]));
		renderApp();
		const button = await screen.findByRole("button", { name: /Loop ze door/ });
		expect(within(button).getByText("3")).toBeInTheDocument();
	});

	it("laat de lijst op Voor jou zoals hij was en opent het stapeltje als een eigen pagina met de weg terug", async () => {
		signedIn();
		fakePc(stand([card(), filler()]));
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /Loop ze door/ }));
		const page = await screen.findByRole("dialog", { name: "Doorlopen" });
		expect(within(page).getByRole("button", { name: "Terug" })).toBeInTheDocument();
		expect(screen.getByText("Daarna")).toBeInTheDocument();
	});

	it("toont de eerste kaart groot met project, titel en uitleg, en hoeveel er zijn", async () => {
		signedIn();
		fakePc(stand([card({ detail: "Mollie is goedkoper." }), filler()]));
		renderApp();
		await openDeck();
		const first = await named("Kaart 1 van 2: Welke provider?");
		expect(within(first).getByText("Kassa")).toBeInTheDocument();
		expect(within(first).getByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		expect(within(first).getByText("Mollie is goedkoper.")).toBeInTheDocument();
		expect(screen.getByText("1 van 2")).toBeInTheDocument();
		// De volgende ligt er net achter, maar is nog niet te lezen of aan te raken.
		expect(document.querySelectorAll(".pwa-dk-slot")).toHaveLength(2);
		expect(document.querySelector('[data-i="1"] article')).toHaveAttribute("aria-hidden", "true");
	});
});

describe("veeg naar rechts", () => {
	it("beantwoordt met de aanbevolen keuze, noemt die op de kaart, en laat 5 seconden ongedaan maken toe", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		// Het label zegt wat rechts doet.
		expect(within(first).getByText("Mollie", { selector: ".pwa-dk-tag" })).toBeInTheDocument();
		swipe(first, 100, 500);
		expect(await screen.findByText("Verstuurd: Mollie")).toBeInTheDocument();
		expect(posts(calls, answerPath("q1"))).toHaveLength(0);
		expect(await named(/Kaart 2 van 2: Een andere vraag/)).toBeInTheDocument();
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, answerPath("q1"))).toHaveLength(1));
		expect(posts(calls, answerPath("q1"))[0]?.body).toMatchObject({ kind: "option", option: 0, revision: "r1" });
	});

	it("opent de kaart bij keuzes zonder aanbeveling: er wordt niets geraden", async () => {
		signedIn();
		const calls = fakePc(stand([card({ options: [{ label: "Licht" }, { label: "Donker" }] }), filler()]));
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		expect(within(first).getByText("Kies zelf", { selector: ".pwa-dk-tag" })).toBeInTheDocument();
		swipe(first, 100, 500);
		expect(await page().findByRole("button", { name: "Licht" })).toBeInTheDocument();
		expect(page().getByRole("button", { name: "Donker" })).toBeInTheDocument();
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
	});

	it("opent de kaart bij een vraag in woorden", async () => {
		signedIn();
		const calls = fakePc(stand([card({ id: "waiting.kas-orch", title: "Wat nu?", options: [] }), filler()]));
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		expect(await page().findByRole("button", { name: "Typ je antwoord" })).toBeInTheDocument();
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
	});

	it("vraagt bij een kaart die moeilijk terug te draaien is altijd eerst 'Weet je het zeker?'", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card({ id: "c1", title: "Alles wissen?", confirm: true, options: [{ label: "Verwijder alles", recommended: true }, { label: "Laten" }] }), filler()]), [`POST ${answerPath("c1")}`]: {} });
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		swipe(first, 100, 600, { stepMs: 5 });
		// Eén veeg maakt het nooit af: de vraag staat er, er is niets verstuurd en de kaart ligt nog bovenaan.
		const sure = await screen.findByRole("dialog", { name: "Weet je het zeker?" });
		expect(sent(calls)).toHaveLength(0);
		expect(screen.queryByText(/Verstuurd:/)).toBeNull();
		expect(screen.getByRole("group", { name: /Kaart 1 van 2: Alles wissen/ })).toBeInTheDocument();
		await userEvent.click(within(sure).getByRole("button", { name: "Nee, terug" }));
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);

		swipe(await named(/Kaart 1 van 2/), 100, 600, { stepMs: 5 });
		await userEvent.click(await screen.findByRole("button", { name: "Ja, verwijder alles" }));
		expect(await screen.findByText("Verstuurd: Verwijder alles")).toBeInTheDocument();
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, answerPath("c1"))).toHaveLength(1));
	});

	it.each([
		["test", "npm run controleer"],
		["do", "npm run bouw"],
	])("opent een kaart om %s met de stappen en Gedaan, en vinkt hem niet af", async (category, command) => {
		signedIn();
		const calls = fakePc(stand([card({ id: "t1", title: "Probeer de kassa", category, command, options: [], detail: "Stap 1: open de kassa." }), filler({ category, options: [], command: "echo ander" })]));
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		expect(await page().findByText(command)).toBeInTheDocument();
		expect(page().getByRole("button", { name: "Gedaan" })).toBeInTheDocument();
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
	});

	it("opent een kaart die het systeem zelf vraagt en keurt niets goed", async () => {
		signedIn();
		const calls = fakePc(stand([], [systemAsk(), systemAsk({ key: "k2", title: "Nog een vraag" })]));
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2: Mag de agent doorgaan/);
		expect(within(first).getByText("Openen", { selector: ".pwa-dk-tag" })).toBeInTheDocument();
		swipe(first, 100, 500);
		expect(await page().findByRole("button", { name: "Naar de chat" })).toBeInTheDocument();
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
	});

	it("telt een kaart die je opende en daar zelf afmaakte als gedaan", async () => {
		signedIn();
		let answered = false;
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": () => ({ items: [card({ id: "t1", title: "Welk thema?", options: [{ label: "Licht" }, { label: "Donker" }] }), filler()].filter((entry) => !(answered && entry.id === "t1")), auto: [] }),
			[`POST ${answerPath("t1")}`]: () => {
				answered = true;
				return {};
			},
			[`POST ${answerPath("f1")}`]: {},
		});
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		await userEvent.click(await page().findByRole("button", { name: "Licht" }));
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, answerPath("t1"))).toHaveLength(1));
		// De kaart sluit zelf als hij is beantwoord, en het stapeltje gaat verder met de volgende.
		expect(await named(/Kaart 2 van 2: Een andere vraag/)).toBeInTheDocument();
		swipe(await named(/Kaart 2 van 2/), 100, 500);
		expect(await screen.findByRole("heading", { name: /^Klaar/ })).toHaveTextContent("Klaar. 2 gedaan");
	});
});

describe("veeg naar links", () => {
	it("bewaart de kaart voor de volgende keer, met 5 seconden ongedaan maken", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${keepPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		expect(within(first).getByText("Volgende keer", { selector: ".pwa-dk-tag" })).toBeInTheDocument();
		swipe(first, 500, 100);
		expect(await screen.findByText("Voor de volgende keer bewaard: Welke provider?")).toBeInTheDocument();
		expect(posts(calls, keepPath("q1"))).toHaveLength(0);
		expect(await named(/Kaart 2 van 2: Een andere vraag/)).toBeInTheDocument();
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, keepPath("q1"))).toHaveLength(1));
		expect(posts(calls, keepPath("q1"))[0]?.body).toMatchObject({ revision: "r1" });
	});

	it("slaat een kaart van het systeem alleen over: er gaat niets naar de pc", async () => {
		signedIn();
		const calls = fakePc(stand([], [systemAsk(), systemAsk({ key: "k2", title: "Nog een vraag" })]));
		renderApp();
		await openDeck();
		expect(within(await named(/Kaart 1 van 2/)).getByText("Nu overslaan", { selector: ".pwa-dk-tag" })).toBeInTheDocument();
		swipe(top(), 500, 100);
		expect(await screen.findByText("Overgeslagen: Mag de agent doorgaan?")).toBeInTheDocument();
		expect(await named(/Kaart 2 van 2: Nog een vraag/)).toBeInTheDocument();
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
		// Ongedaan maken zet hem terug bovenaan.
		await userEvent.click(screen.getByRole("button", { name: "Ongedaan maken" }));
		expect(await named(/Kaart 1 van 2: Mag de agent doorgaan/)).toBeInTheDocument();
	});
});

describe("ongedaan maken, mislukken en geen verbinding", () => {
	it.each([
		["rechts", 100, 500, answerPath, "Verstuurd: Mollie"],
		["links", 500, 100, keepPath, "Voor de volgende keer bewaard: Welke provider?"],
	])("zet de kaart na een veeg naar %s terug bovenaan met Ongedaan maken, en verstuurt niets", async (_side, from, to, path, toast) => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${path("q1")}`]: {} });
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), from, to);
		expect(await screen.findByText(toast)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Ongedaan maken" }));
		expect(await named(/Kaart 1 van 2: Welke provider\?/)).toBeInTheDocument();
		act(() => flushHeld());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(posts(calls, path("q1"))).toHaveLength(0);
		// En hij telt niet mee als gedaan.
		expect(screen.getByText("1 van 2")).toBeInTheDocument();
	});

	it("zet de kaart terug met de bekende foutregel als het versturen mislukt", async () => {
		signedIn();
		fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: () => errorReply(500, "BOOM", "stuk") });
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		await screen.findByText("Verstuurd: Mollie");
		act(() => flushHeld());
		const first = await named(/Kaart 1 van 2: Welke provider\?/);
		expect(await within(first).findByRole("alert")).toHaveTextContent("Versturen is niet gelukt: Mollie.");
		expect(within(first).getByRole("button", { name: "Opnieuw" })).toBeInTheDocument();
	});

	it("verstuurt niets als de pc niet bereikbaar is: de kaart veert terug met de bekende melding", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {}, [`POST ${keepPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
		window.dispatchEvent(new Event("offline"));
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		expect(await screen.findByText(/Je pc is niet bereikbaar. Er is niets verstuurd/)).toBeInTheDocument();
		expect(top().style.transform).toMatch(/translate3d\(0/);
		swipe(top(), 500, 100);
		expect(await named(/Kaart 1 van 2: Welke provider\?/)).toBeInTheDocument();
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
		vi.restoreAllMocks();
	});
});

describe("het gevoel van de veeg", () => {
	it("volgt de vinger één op één en laat een korte, langzame veeg terugveren zonder iets te doen", async () => {
		signedIn();
		const calls = fakePc(stand([card(), filler()]));
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		touch(first, "touchstart", 100, 300, 0);
		touch(first, "touchmove", 140, 302, 100);
		touch(first, "touchmove", 180, 303, 200);
		expect(first.style.transform).toMatch(/^translate3d\(80px,0,0\)/);
		touch(first, "touchend", 180, 303, 1200);
		expect(first.style.transform).toMatch(/translate3d\(0/);
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
		expect(screen.getByText("1 van 2")).toBeInTheDocument();
	});

	it("telt een korte worp op snelheid", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 160, { stepMs: 6 });
		expect(await screen.findByText("Verstuurd: Mollie")).toBeInTheDocument();
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, answerPath("q1"))).toHaveLength(1));
	});

	it("laat een veeg omhoog of omlaag een lange uitleg scrollen in plaats van te vegen", async () => {
		signedIn();
		const calls = fakePc(stand([card({ detail: `${"Een lange alinea met uitleg. ".repeat(200)}` }), filler()]));
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		expect(first.querySelector(".pwa-dk-d")).not.toBeNull();
		touch(first, "touchstart", 150, 400, 0);
		const move = touch(first, "touchmove", 158, 330, 20);
		touch(first, "touchmove", 290, 200, 40);
		touch(first, "touchend", 290, 200, 60);
		// Het scrollen is van de browser: niets is tegengehouden en de kaart is niet bewogen.
		expect(move.defaultPrevented).toBe(false);
		expect(first.style.transform).toBe("");
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
	});

	it("laat een afgebroken aanraking nooit een antwoord versturen: de kaart veert altijd terug", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {}, [`POST ${keepPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		for (const [from, to] of [[100, 500], [500, 100]] as const) {
			const first = await named(/Kaart 1 van 2/);
			// Ver en snel gesleept, en dan neemt de browser de aanraking over.
			touch(first, "touchstart", from, 300, 0);
			for (let i = 1; i <= 8; i++) touch(first, "touchmove", from + ((to - from) * i) / 8, 300, i * 12);
			expect(first.style.transform).toMatch(/translate3d\((4|-4)00px/);
			touch(first, "touchcancel", to, 300, 110);
			expect(first.style.transform).toMatch(/translate3d\(0/);
			act(() => flushHeld());
			expect(screen.queryByText(/Verstuurd:|bewaard:/)).toBeNull();
		}
		expect(sent(calls)).toHaveLength(0);
		expect(screen.getByText("1 van 2")).toBeInTheDocument();
	});

	it("laat een veeg vanaf de linkerrand aan iOS: de kaart beweegt niet", async () => {
		signedIn();
		const calls = fakePc(stand([card(), filler()]));
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		touch(first, "touchstart", 8, 300, 0);
		const move = touch(first, "touchmove", 200, 302, 20);
		touch(first, "touchend", 400, 302, 40);
		expect(move.defaultPrevented).toBe(false);
		expect(first.style.transform).toBe("");
		act(() => flushHeld());
		expect(sent(calls)).toHaveLength(0);
	});

	it("houdt de pagina zelf open als de kaart veegt: die veeg is van de kaart, niet van 'terug'", async () => {
		signedIn();
		fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		await screen.findByText("Verstuurd: Mollie");
		expect(screen.getByRole("dialog", { name: "Doorlopen" })).toBeInTheDocument();
		expect(await named(/Kaart 2 van 2/)).toBeInTheDocument();
	});

	it("vliegt de kaart met beweging weg, en met minder beweging alleen met een korte fade", async () => {
		signedIn();
		fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		swipe(first, 100, 500);
		// Met beweging rolt de kaart naar buiten het scherm.
		expect(first.style.transform).toMatch(/translate3d\(1\d{3}/);
		await screen.findByText("Verstuurd: Mollie");
	});

	it("vervaagt alleen als de eigenaar om minder beweging vroeg", async () => {
		signedIn();
		vi.stubGlobal("matchMedia", (query: string) => ({ matches: /reduce/.test(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false }));
		fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		swipe(first, 100, 500);
		expect(first.style.opacity).toBe("0");
		expect(first.style.transform).not.toMatch(/translate3d\(1\d{3}/);
		expect(await screen.findByText("Verstuurd: Mollie")).toBeInTheDocument();
	});
});

describe("een kaart die verandert terwijl je hem vasthoudt", () => {
	it("blijft in je hand als hij op de pc wordt afgehandeld, doet niets als je loslaat, en verdwijnt dan rustig", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {}, [`POST ${keepPath("q1")}`]: {} });
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		touch(first, "touchstart", 100, 300, 0);
		touch(first, "touchmove", 200, 301, 30);
		touch(first, "touchmove", 330, 301, 60);
		// Intussen is de kaart op de pc beantwoord.
		act(() => holdSend({ key: `${LOCAL}:kas:q1`, label: "elders", send: () => new Promise(() => undefined), now: true }));
		expect(await screen.findByText("Deze kaart is intussen afgehandeld.")).toBeInTheDocument();
		expect(first).toBeInTheDocument();
		expect(first.style.transform).toMatch(/translate3d\(230px/);
		touch(first, "touchmove", 500, 301, 90);
		touch(first, "touchend", 500, 301, 100);
		await waitFor(() => expect(screen.queryByText("Deze kaart is intussen afgehandeld.")).toBeNull());
		expect(await named(/Een andere vraag/)).toBeInTheDocument();
		act(() => flushHeld());
		expect(posts(calls, answerPath("q1"))).toHaveLength(0);
		expect(posts(calls, keepPath("q1"))).toHaveLength(0);
	});

	it("laat een nieuwe kaart achteraan komen zonder dat de kaart in je hand beweegt", async () => {
		signedIn();
		let items = [card(), filler()];
		fakePc({ ...baseRoutes, "GET /api/v1/stand": () => ({ items, auto: [] }) });
		const view = renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		touch(first, "touchstart", 100, 300, 0);
		touch(first, "touchmove", 160, 301, 30);
		const before = first.style.transform;
		// Een nieuwere kaart komt binnen: die hoort niet vóór de kaart in je hand.
		items = [card({ id: "n1", title: "Nieuwste vraag", updatedAt: "2026-12-22T11:00:00Z" }), ...items];
		await act(async () => void (await view.queryClient.invalidateQueries({ queryKey: ["stand"] })));
		await waitFor(() => expect(first).toHaveAttribute("aria-label", "Kaart 1 van 3: Welke provider?"));
		expect(first.style.transform).toBe(before);
		touch(first, "touchend", 160, 301, 3000);
		expect(first.isConnected).toBe(true);
		expect(top()).toBe(first);
	});
});

describe("de knoppen, het toetsenbord en de schermlezer", () => {
	it("geeft twee grote knoppen die noemen wat ze doen, en doen wat een veeg doet", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {}, [`POST ${keepPath("f1")}`]: {} });
		renderApp();
		await openDeck();
		const right = screen.getByRole("button", { name: "Mollie, versturen: Welke provider?" });
		const left = screen.getByRole("button", { name: "Volgende keer: Welke provider?" });
		expect(left).toBeInTheDocument();
		await userEvent.click(right);
		expect(await screen.findByText("Verstuurd: Mollie")).toBeInTheDocument();
		// Focus gaat naar de volgende kaart, en zijn naam en plek worden voorgelezen.
		await waitFor(() => expect(document.activeElement).toHaveAttribute("aria-label", "Kaart 2 van 2: Een andere vraag"));
		await userEvent.click(screen.getByRole("button", { name: "Volgende keer: Een andere vraag" }));
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, keepPath("f1"))).toHaveLength(1));
	});

	it("doet met de pijltjestoetsen wat de veeg doet", async () => {
		signedIn();
		const calls = fakePc({ ...stand([card(), filler()]), [`POST ${keepPath("q1")}`]: {}, [`POST ${answerPath("f1")}`]: {} });
		renderApp();
		await openDeck();
		(await named(/Kaart 1 van 2/)).focus();
		await userEvent.keyboard("{ArrowLeft}");
		expect(await screen.findByText("Voor de volgende keer bewaard: Welke provider?")).toBeInTheDocument();
		await userEvent.keyboard("{ArrowRight}");
		expect(await screen.findByText("Verstuurd: Mollie")).toBeInTheDocument();
		act(() => flushHeld());
		await waitFor(() => expect(posts(calls, keepPath("q1"))).toHaveLength(1));
		await waitFor(() => expect(posts(calls, answerPath("f1"))).toHaveLength(1));
	});

	it("kapt een lang label op de kaart af, maar noemt voor de schermlezer de hele keuze", async () => {
		signedIn();
		const long = "Ja, verstuur de hele lange uitnodiging naar iedereen op de lijst";
		fakePc(stand([card({ options: [{ label: long, recommended: true }, { label: "Nee" }] }), filler()]));
		renderApp();
		await openDeck();
		const first = await named(/Kaart 1 van 2/);
		// Op de kaart is het label kort, voor de schermlezer staat de hele keuze er.
		expect(within(first).getByText(/^Ja, verstuur de hele lange/, { selector: ".pwa-dk-tag" }).lastChild!.textContent!.length).toBeLessThanOrEqual(34);
		expect(screen.getByRole("button", { name: `${long}, versturen: Welke provider?` })).toBeInTheDocument();
	});
});

describe("de kaart helemaal openen", () => {
	const explained = () =>
		card({ detail: "Mollie is goedkoper.", link: "https://example.org/prijzen", command: "echo test", sourceSessionId: "kas-orch", sourceTurnId: "t1" });
	const chat = () => snapshot([message(1, "user", "Wat kost het?"), { ...message(2, "assistant", "Mollie is goedkoper en sneller, dus kies die."), turnId: "t1" }, { ...message(3, "assistant", "Een ander antwoord."), turnId: "t2" }]);

	it("opent met een tik de hele kaart met uitleg, link, opdracht, alle antwoorden en de uitleg uit de chat, en terug komt op dezelfde plek", async () => {
		signedIn();
		fakePc({ ...stand([explained(), filler()]), "GET /api/v1/sessions/kas-orch/conversation": chat() });
		renderApp();
		await openDeck();
		await userEvent.click(await named(/Kaart 1 van 2/));
		expect(await page().findByRole("button", { name: "Mollie" })).toBeInTheDocument();
		expect(page().getByRole("button", { name: "Stripe" })).toBeInTheDocument();
		expect(page().getByText("echo test")).toBeInTheDocument();
		expect(page().getByRole("link", { name: /Open de link/ })).toBeInTheDocument();
		expect(await page().findByRole("heading", { name: "Uitleg" })).toBeInTheDocument();
		expect(await screen.findByText(/Mollie is goedkoper en sneller, dus kies die/)).toBeInTheDocument();
		// Alleen de beurt van deze kaart, niet een andere.
		expect(screen.queryByText("Een ander antwoord.")).toBeNull();

		await userEvent.click(screen.getAllByRole("button", { name: "Terug" }).at(-1)!);
		expect(await named(/Kaart 1 van 2: Welke provider\?/)).toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "Uitleg" })).toBeNull();
	});

	it("zegt rustig dat de uitleg er niet is bij een kaart zonder chatbeurt", async () => {
		signedIn();
		fakePc(stand([card(), filler()]));
		renderApp();
		await openDeck();
		await userEvent.click(await named(/Kaart 1 van 2/));
		expect(await screen.findByRole("heading", { name: "Uitleg" })).toBeInTheDocument();
		expect(await screen.findByText(/De uitleg is niet meer te vinden/)).toBeInTheDocument();
	});

	it("toont de uitleg ook op een kaart die je vanuit Voor jou opent", async () => {
		signedIn();
		fakePc({ ...stand([card(), card({ id: "e1", title: "Tweede", updatedAt: OLDER, sourceSessionId: "kas-orch", sourceTurnId: "t1" })]), "GET /api/v1/sessions/kas-orch/conversation": chat() });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /Tweede/ }));
		expect(await screen.findByText(/Mollie is goedkoper en sneller/)).toBeInTheDocument();
	});

	it("laat een lange uitleg kort beginnen met Toon meer", async () => {
		signedIn();
		const long = `${"Een regel uitleg. ".repeat(400)}`;
		fakePc({ ...stand([explained(), filler()]), "GET /api/v1/sessions/kas-orch/conversation": snapshot([{ ...message(2, "assistant", long), turnId: "t1" }]) });
		renderApp();
		await openDeck();
		await userEvent.click(await named(/Kaart 1 van 2/));
		expect(await screen.findByText(/Een regel uitleg/)).toBeInTheDocument();
		// In een testomgeving is niets te meten; de hoogte is het werk van de browser.
		expect(document.querySelector(".pwa-uitleg-t")).not.toBeNull();
	});
});

describe("het einde", () => {
	it("zegt rustig wat er gedaan is, met de weg terug", async () => {
		signedIn();
		let bewaard = false;
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": () => ({ items: bewaard ? [] : [card(), filler()], auto: [] }),
			[`POST ${answerPath("q1")}`]: {},
			[`POST ${keepPath("f1")}`]: () => {
				bewaard = true;
				return {};
			},
		});
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		swipe(await named(/Kaart 2 van 2/), 500, 100);
		const title = await screen.findByRole("heading", { name: /^Klaar/ });
		expect(title).toHaveTextContent("Klaar. 1 gedaan, 1 voor de volgende keer");
		const end = title.parentElement!;
		expect(end.textContent).not.toMatch(/streak|reeks|!/i);
		await userEvent.click(within(end).getByRole("button", { name: "Terug naar Voor jou" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Doorlopen" })).toBeNull());
	});

	it("telt door tot de laatste kaart en sluit dan af", async () => {
		signedIn();
		fakePc({ ...stand([card(), filler()]), [`POST ${answerPath("q1")}`]: {}, [`POST ${answerPath("f1")}`]: {} });
		renderApp();
		await openDeck();
		swipe(await named(/Kaart 1 van 2/), 100, 500);
		expect(await named(/Kaart 2 van 2/)).toBeInTheDocument();
		expect(screen.getByText("2 van 2")).toBeInTheDocument();
		swipe(await named(/Kaart 2 van 2/), 100, 500);
		expect(await screen.findByRole("heading", { name: /^Klaar/ })).toHaveTextContent("Klaar. 2 gedaan");
	});
});
