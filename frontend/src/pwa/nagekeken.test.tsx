import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, message, renderApp, snapshot, standItem } from "./test-pc";
import { readDraft, replyDraftKey } from "./lib/drafts";
import { hideToast, showToast, toastNow } from "./lib/toast";

cleanPhone();

const ANSWER = "POST /api/v1/stand/projects/kas/items/q1/answer";
const SLOW = { timeout: 6000 };

describe("de hoofdschermen", () => {
	it("loggen geen fouten in de console, ook niet na een poosje", async () => {
		signedIn();
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		fakePc({ ...baseRoutes });
		renderApp();
		await screen.findByRole("heading", { name: "Welke provider?" }, SLOW);
		const bar = screen.getByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		await screen.findByLabelText("Zoek een chat", {}, SLOW);
		await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
		await screen.findByRole("button", { name: /Kassa/ }, SLOW);
		await userEvent.click(within(bar).getByRole("button", { name: /Voor jou/ }));
		await new Promise((resolve) => setTimeout(resolve, 600));
		// Alleen echte fouten tellen: de act()-waarschuwing van React voor een los ingeladen onderdeel hoort bij de test, niet bij de app.
		const real = error.mock.calls.map((call) => String(call[0]).slice(0, 160)).filter((line) => !line.includes('not wrapped in act'));
		expect(real).toEqual([]);
		error.mockRestore();
	});
});

describe("een melding", () => {
	it("sluit met het kruisje", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		await screen.findByRole("heading", { name: "Welke provider?" }, SLOW);
		act(() => {
			showToast("Dat is niet gelukt.", { tone: "error" });
		});
		await userEvent.click(await screen.findByRole("button", { name: "Sluit de melding" }));
		expect(toastNow()).toBeUndefined();
		act(() => hideToast());
	});
});

describe("een antwoord dat niet aankomt", () => {
	it("staat bij de kaart zelf, met Opnieuw en een kruisje, en dan niet óók als melding", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [ANSWER]: () => errorReply(500, "BOOM", "kapot") });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }, SLOW));
		const alert = await screen.findByRole("alert", {}, { timeout: 9000 });
		expect(alert).toHaveTextContent("Versturen is niet gelukt: Mollie");
		// Je ziet de foutregel op de kaart, dus dezelfde tekst staat er niet nog eens als melding.
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(toastNow()).toBeUndefined();
		// De kaart is er weer, met zijn knoppen.
		expect(screen.getByRole("button", { name: "Later" })).toBeInTheDocument();
		await userEvent.click(within(alert).getByRole("button", { name: "Sluit deze melding" }));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(calls.filter((call) => call.path.endsWith("/answer")).length).toBe(1);
	}, 20000);
});

describe("de lijst met chats", () => {
	it("zegt niet dat er geen berichten zijn zolang het laatste bericht nog laadt of niet kwam", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/sessions/kas-orch/conversation": () => errorReply(500, "BOOM", "kapot") });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		const row = await screen.findByRole("button", { name: /Kassa/ }, SLOW);
		await waitFor(() => expect(row).toHaveTextContent("kon niet worden geladen"), SLOW);
		expect(screen.queryByText("Nog geen berichten")).toBeNull();
	});

	it("zegt het wel als het antwoord leeg terugkwam", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/sessions/kas-orch/conversation": { messages: [], controller: "none" } });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		expect(await screen.findByText("Nog geen berichten", {}, SLOW)).toBeInTheDocument();
	});
});

const ownItem = (over: Record<string, unknown> = {}) => standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "q1", title: "Welke provider?", options: [{ label: "Mollie", recommended: true }], ...over });
const withStand = (items: unknown[]) => ({ ...baseRoutes, "GET /api/v1/stand": { items, auto: [] } });

describe("je eigen antwoord gaat niet verloren", () => {
	it("blijft staan met zijn foto's als je op 'Nee, terug' tikt, en is pas weg als het echt is verstuurd", async () => {
		signedIn();
		const calls = fakePc({ ...withStand([ownItem({ confirm: true })]), [ANSWER]: {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }, SLOW));
		let sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		await userEvent.type(within(sheet).getByLabelText("Jouw antwoord"), "Liever Stripe");
		await userEvent.upload(within(sheet).getByLabelText("Foto toevoegen"), new File(["a"], "een.png", { type: "image/png" }));
		await waitFor(() => expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1));
		await userEvent.click(within(sheet).getByRole("button", { name: "Verstuur" }));
		const sure = await screen.findByRole("dialog", { name: "Weet je het zeker?" }, SLOW);
		await userEvent.click(within(sure).getByRole("button", { name: "Nee, terug" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Weet je het zeker?" })).toBeNull());

		// Alles staat er nog: de tekst én de foto.
		await userEvent.click(screen.getByRole("button", { name: "Zelf typen" }));
		sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		expect(within(sheet).getByLabelText("Jouw antwoord")).toHaveValue("Liever Stripe");
		expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1);
		expect(calls.some((call) => call.path.endsWith("/answer"))).toBe(false);

		await userEvent.click(within(sheet).getByRole("button", { name: "Verstuur" }));
		await userEvent.click(within(await screen.findByRole("dialog", { name: "Weet je het zeker?" }, SLOW)).getByRole("button", { name: /^Ja,/ }));
		// Tijdens het wachten (Ongedaan maken) staat de tekst nog bewaard; pas na het versturen is hij weg.
		expect(readDraft(replyDraftKey("local:kas:q1"))).toBe("Liever Stripe");
		await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/answer"))).toHaveLength(1), { timeout: 7000 });
		await waitFor(() => expect(readDraft(replyDraftKey("local:kas:q1"))).toBe(""));
	}, 20000);

	it("heeft na Ongedaan maken nog steeds zijn tekst én zijn foto's", async () => {
		signedIn();
		const calls = fakePc({ ...withStand([ownItem()]), [ANSWER]: {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }, SLOW));
		let sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		await userEvent.type(within(sheet).getByLabelText("Jouw antwoord"), "Liever Stripe");
		await userEvent.upload(within(sheet).getByLabelText("Foto toevoegen"), [new File(["a"], "een.png", { type: "image/png" }), new File(["b"], "twee.png", { type: "image/png" })]);
		await waitFor(() => expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(2));
		await userEvent.click(within(sheet).getByRole("button", { name: "Verstuur" }));
		// De kaart is even weg; je haalt het antwoord terug.
		await userEvent.click(await screen.findByRole("button", { name: "Ongedaan maken" }, SLOW));
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }, SLOW));
		sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		expect(within(sheet).getByLabelText("Jouw antwoord")).toHaveValue("Liever Stripe");
		expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(2);
		expect(calls.some((call) => call.path.endsWith("/answer"))).toBe(false);
	}, 20000);

	it("heeft na een mislukt antwoord nog steeds zijn tekst én zijn foto, en Opnieuw stuurt ze mee", async () => {
		signedIn();
		let fail = true;
		const calls = fakePc({ ...withStand([ownItem()]), [ANSWER]: () => (fail ? errorReply(500, "BOOM", "kapot") : {}) });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }, SLOW));
		let sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		await userEvent.type(within(sheet).getByLabelText("Jouw antwoord"), "Liever Stripe");
		await userEvent.upload(within(sheet).getByLabelText("Foto toevoegen"), new File(["a"], "een.png", { type: "image/png" }));
		await waitFor(() => expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1));
		await userEvent.click(within(sheet).getByRole("button", { name: "Verstuur" }));
		const alert = await screen.findByRole("alert", {}, { timeout: 9000 });
		// De pc weigerde het: tekst en foto staan er nog als je opnieuw begint.
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }, SLOW));
		sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		expect(within(sheet).getByLabelText("Jouw antwoord")).toHaveValue("Liever Stripe");
		expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Jouw antwoord" })).toBeNull());
		// Opnieuw stuurt het met de foto, en daarna is alles weg.
		fail = false;
		await userEvent.click(within(alert).getByRole("button", { name: "Opnieuw" }));
		await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/answer"))).toHaveLength(2), SLOW);
		const resent = calls.filter((call) => call.path.endsWith("/answer"))[1]!.body as { attachments?: unknown[] };
		expect(resent.attachments).toHaveLength(1);
		await waitFor(() => expect(readDraft(replyDraftKey("local:kas:q1"))).toBe(""));
	}, 30000);

	it("laat het blad open met alles erin als je pc niet bereikbaar is", async () => {
		signedIn();
		const calls = fakePc({ ...withStand([ownItem()]), "GET /api/v1/projects": () => errorReply(503, "DOWN", "x"), [ANSWER]: {} });
		renderApp();
		await screen.findByText(/Je pc is niet bereikbaar/, {}, SLOW);
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }, SLOW));
		const sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		await userEvent.type(within(sheet).getByLabelText("Jouw antwoord"), "Wacht even");
		await userEvent.upload(within(sheet).getByLabelText("Foto toevoegen"), new File(["a"], "een.png", { type: "image/png" }));
		await waitFor(() => expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1));
		await userEvent.click(within(sheet).getByRole("button", { name: "Verstuur" }));
		expect(await screen.findByText("Je pc is niet bereikbaar. Er is niets verstuurd.")).toBeInTheDocument();
		expect(screen.getByRole("dialog", { name: "Jouw antwoord" })).toBeInTheDocument();
		expect(within(screen.getByRole("dialog", { name: "Jouw antwoord" })).getByLabelText("Jouw antwoord")).toHaveValue("Wacht even");
		expect(within(screen.getByRole("dialog", { name: "Jouw antwoord" })).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1);
		expect(calls.some((call) => call.path.endsWith("/answer"))).toBe(false);
	}, 20000);
});

describe("Ongedaan maken blijft staan", () => {
	it("ook als een andere melding komt, zolang het antwoord nog wacht", async () => {
		signedIn();
		const calls = fakePc({ ...withStand([ownItem(), ownItem({ id: "q2", title: "Logo vervangen?", options: [] })]), [ANSWER]: {}, "POST /api/v1/stand/projects/kas/items/q2/keep": {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }, SLOW));
		expect(await screen.findByRole("button", { name: "Ongedaan maken" })).toBeInTheDocument();
		// Een tweede kaart zet op Later: dat meldt "Voor later bewaard", maar het Ongedaan maken blijft.
		await userEvent.click(await screen.findByRole("button", { name: "Later" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/q2/keep"))).toBe(true));
		expect(screen.getByRole("button", { name: "Ongedaan maken" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Ongedaan maken" }));
		// Daarna komt de wachtende melding alsnog, en het antwoord is nooit verstuurd.
		expect(await screen.findByText("Voor later bewaard")).toBeInTheDocument();
		expect(calls.some((call) => call.path.endsWith("/q1/answer"))).toBe(false);
	}, 20000);
});

describe("een mislukt antwoord dat je niet mag missen", () => {
	it("zegt het ook als je het antwoord vanuit een chat gaf", async () => {
		signedIn();
		// De kaart hoort zeker bij het bericht van deze chat (zijn beurt), dus de knoppen staan in de chat.
		const turn = (entry: ReturnType<typeof message>) => ({ ...entry, turnId: "t1" });
		fakePc({
			...withStand([ownItem({ sourceSessionId: "kas-orch", sourceTurnId: "t1", options: [{ label: "Mollie", recommended: true }, { label: "Stripe", recommended: false }] })]),
			"GET /api/v1/sessions/kas-orch/conversation": snapshot([turn(message(1, "user", "Status?")), turn(message(2, "assistant", "Welke provider wil je?"))]),
			[ANSWER]: () => errorReply(500, "BOOM", "kapot"),
		});
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" }, SLOW);
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }, SLOW));
		const chat = await screen.findByRole("dialog", { name: "Kassa" }, SLOW);
		const group = await within(chat).findByRole("group", { name: "Antwoord op: Welke provider?" }, SLOW);
		await userEvent.click(within(group).getByRole("button", { name: "Mollie" }));
		// Na 5 seconden gaat het weg, mislukt, en dan staat er een melding terwijl je nog in de chat zit.
		expect(await screen.findByText("Versturen is niet gelukt: Mollie", {}, { timeout: 9000 })).toBeInTheDocument();
		expect(screen.getByRole("dialog", { name: "Kassa" })).toBeInTheDocument();
	}, 20000);

	it("probeert het bij Opnieuw niet op een veranderde vraag, en zegt dat de vraag veranderd is", async () => {
		signedIn();
		let revision = "r1";
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/stand": () => ({ items: [standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "q1", revision, title: "Welke provider?", options: [{ label: "Mollie", recommended: true }] })], auto: [] }), [ANSWER]: () => errorReply(409, "STALE", "oud") });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }, SLOW));
		const alert = await screen.findByRole("alert", {}, { timeout: 9000 });
		expect(calls.filter((call) => call.path.endsWith("/answer"))).toHaveLength(1);
		// Intussen is de vraag veranderd op je pc.
		revision = "r2";
		await userEvent.click(within(alert).getByRole("button", { name: "Opnieuw" }));
		expect((await screen.findAllByText(/De vraag is veranderd/, {}, SLOW)).length).toBeGreaterThan(0);
		expect(calls.filter((call) => call.path.endsWith("/answer"))).toHaveLength(1);
	}, 25000);

	it("stuurt bij Opnieuw wel als de vraag nog dezelfde is", async () => {
		signedIn();
		let fail = true;
		const calls = fakePc({ ...baseRoutes, [ANSWER]: () => (fail ? errorReply(500, "BOOM", "kapot") : {}) });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }, SLOW));
		const alert = await screen.findByRole("alert", {}, { timeout: 9000 });
		fail = false;
		await userEvent.click(within(alert).getByRole("button", { name: "Opnieuw" }));
		await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/answer"))).toHaveLength(2), SLOW);
	}, 25000);
});
