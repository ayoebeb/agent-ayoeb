import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { fakePc, renderApp, standItem } from "./test-pc";

cleanPhone();

const ANSWER = "POST /api/v1/stand/projects/kas/items/q1/answer";
const item = (over: Record<string, unknown> = {}) => standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "q1", title: "Welke provider?", options: [{ label: "Mollie", recommended: true }, { label: "Stripe", recommended: false }], ...over });
const stand = (items: unknown[], auto: unknown[] = []) => ({ ...baseRoutes, "GET /api/v1/stand": { items, auto } });
const posts = (calls: ReturnType<typeof fakePc>, path: string) => calls.filter((call) => call.method === "POST" && call.path === path.replace("POST ", ""));

describe("Voor jou", () => {
	it("toont per ding dat wacht een volle kaart met de vraag, de uitleg en de knoppen, en de rest eronder", async () => {
		signedIn();
		fakePc(stand([item({ detail: "Mollie is goedkoper." }), item({ id: "q2", title: "Logo vervangen?", options: [] })]));
		renderApp();

		expect(await screen.findByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		expect(screen.getByText("Mollie is goedkoper.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Mollie" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Stripe" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Zelf typen" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Naar de chat" })).toBeInTheDocument();
		// De tweede staat onder "Daarna", niet als tweede volle kaart.
		expect(screen.getByText("Daarna")).toBeInTheDocument();
		expect(screen.getAllByRole("heading", { name: /Welke provider|Logo vervangen/ })).toHaveLength(1);
	});

	it("verstuurt een keuze pas na 5 seconden, één keer, en de kaart is er dan al niet meer", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item()]), [ANSWER]: { item: item() } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }));
		expect(screen.queryByRole("heading", { name: "Welke provider?" })).toBeNull();
		expect(screen.getByText("Verstuurd: Mollie")).toBeInTheDocument();
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(posts(calls, ANSWER)).toHaveLength(0);
		await waitFor(() => expect(posts(calls, ANSWER)).toHaveLength(1), { timeout: 6000 });
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(posts(calls, ANSWER)).toHaveLength(1);
		expect(posts(calls, ANSWER)[0]?.body).toMatchObject({ kind: "option", option: 0, revision: "r1" });
	});

	it("haalt een antwoord terug met Ongedaan maken: er gaat niets weg en de kaart komt terug", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item()]), [ANSWER]: { item: item() } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Stripe" }));
		await userEvent.click(await screen.findByRole("button", { name: "Ongedaan maken" }));

		expect(await screen.findByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		await new Promise((resolve) => setTimeout(resolve, 5600));
		expect(posts(calls, ANSWER)).toHaveLength(0);
	});

	it("stuurt het eerste antwoord meteen als er een tweede volgt", async () => {
		signedIn();
		const second = item({ id: "q2", title: "Tweede vraag" });
		const calls = fakePc({ ...stand([item(), second]), [ANSWER]: {}, "POST /api/v1/stand/projects/kas/items/q2/answer": {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }));
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }));

		await waitFor(() => expect(posts(calls, ANSWER)).toHaveLength(1));
		expect(posts(calls, "POST /api/v1/stand/projects/kas/items/q2/answer")).toHaveLength(0);
	});

	it("stuurt meteen als de app naar de achtergrond gaat", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item()]), [ANSWER]: {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }));
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
		await waitFor(() => expect(posts(calls, ANSWER)).toHaveLength(1));
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
	});

	it("vraagt eerst 'Weet je het zeker?' bij wat moeilijk terug te draaien is", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item({ confirm: true, options: [{ label: "Ja, haal weg", recommended: true }, { label: "Laten", recommended: false }] })]), [ANSWER]: {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Ja, haal weg" }));

		const sheet = await screen.findByRole("dialog", { name: "Weet je het zeker?" });
		await userEvent.click(within(sheet).getByRole("button", { name: "Nee, terug" }));
		expect(posts(calls, ANSWER)).toHaveLength(0);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Weet je het zeker?" })).toBeNull());

		await userEvent.click(screen.getByRole("button", { name: "Ja, haal weg" }));
		const again = await screen.findByRole("dialog", { name: "Weet je het zeker?" });
		await userEvent.click(within(again).getByRole("button", { name: "Ja, haal weg" }));
		expect(await screen.findByText("Verstuurd: Ja, haal weg")).toBeInTheDocument();
	});

	it("laat je met eigen woorden antwoorden, met foto's, en onthoudt wat je typte", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item()]), [ANSWER]: {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Zelf typen" }));
		let sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		await userEvent.type(within(sheet).getByLabelText("Jouw antwoord"), "Nog niet, wacht op de bank");
		await userEvent.upload(within(sheet).getByLabelText("Foto toevoegen"), [new File(["a"], "een.png", { type: "image/png" }), new File(["b"], "twee.png", { type: "image/png" })]);
		await waitFor(() => expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(2));
		// Eén foto weghalen kan.
		await userEvent.click(within(sheet).getByRole("button", { name: "Foto 1 verwijderen" }));
		expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(1);

		// Sluiten zonder te versturen: de tekst staat er nog als je terugkomt.
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByRole("button", { name: "Zelf typen" }));
		sheet = await screen.findByRole("dialog", { name: "Jouw antwoord" });
		expect(within(sheet).getByLabelText("Jouw antwoord")).toHaveValue("Nog niet, wacht op de bank");

		await userEvent.click(within(sheet).getByRole("button", { name: "Verstuur" }));
		expect(await screen.findByText(/Verstuurd: Nog niet, wacht op de bank met 1 foto/)).toBeInTheDocument();
		await waitFor(() => expect(posts(calls, ANSWER)).toHaveLength(1), { timeout: 6500 });
		const body = posts(calls, ANSWER)[0]!.body as { kind: string; text: string; attachments?: unknown[] };
		expect(body).toMatchObject({ kind: "text", text: "Nog niet, wacht op de bank" });
		expect(body.attachments).toHaveLength(1);
	});

	it("zet een kaart op Later, en die staat dan onder Later", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item()]), "POST /api/v1/stand/projects/kas/items/q1/keep": {} });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Later" }));
		await waitFor(() => expect(posts(calls, "POST /api/v1/stand/projects/kas/items/q1/keep")).toHaveLength(1));
		expect(calls.find((call) => call.path.endsWith("/keep"))?.body).toMatchObject({ revision: "r1" });
	});

	it("zegt dat er niets verstuurd is als je pc niet bereikbaar is", async () => {
		signedIn();
		const calls = fakePc({ ...stand([item()]), [ANSWER]: {} });
		renderApp();
		await screen.findByRole("button", { name: "Mollie" });
		vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
		window.dispatchEvent(new Event("offline"));
		await userEvent.click(screen.getByRole("button", { name: "Mollie" }));
		expect(await screen.findByText(/Je pc is niet bereikbaar. Er is niets verstuurd/)).toBeInTheDocument();
		expect(posts(calls, ANSWER)).toHaveLength(0);
		vi.restoreAllMocks();
	});

	it("laat een bericht zonder vraag afvinken met Gedaan en een commando kopiëren", async () => {
		signedIn();
		fakePc(stand([item({ id: "i1", title: "Draai de migratie", category: "do", options: [], command: "npm run klaar", detail: "" })]));
		renderApp();
		expect(await screen.findByRole("button", { name: "Gedaan" })).toBeInTheDocument();
		expect(screen.getByText("npm run klaar")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Kopieer opdracht" })).toBeInTheDocument();
	});

	it("toont een lege staat als niets wacht", async () => {
		signedIn();
		fakePc(stand([]));
		renderApp();
		expect(await screen.findByText(/Niets wacht op jou/i)).toBeInTheDocument();
	});
});

describe("Voor jou: eigen kaarten van de app", () => {
	it("toont de regels als lijst, 'Loop ze door' als enige hoofdknop en laat chat en uitleg weg", async () => {
		signedIn();
		const line = (id: string, label: string) => ({ label, recommended: false, openProject: "kas", openItem: id });
		const morning = item({
			projectId: "assistent",
			projectName: "Assistent",
			sessionId: "system",
			id: "morning",
			title: "Goedemorgen. 2 dingen wachten op je.",
			options: [line("a", "Kassa: Welke provider?"), line("b", "Kassa: Logo vervangen?"), { label: "Loop ze door", recommended: false, deck: true }, { label: "Minder hiervan", recommended: false }],
		});
		fakePc(stand([morning, item({ id: "a" }), item({ id: "b", title: "Logo vervangen?" })]));
		renderApp();

		expect(await screen.findByRole("heading", { name: "Goedemorgen. 2 dingen wachten op je." })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Loop ze door" })).toHaveAttribute("data-p");
		expect(screen.getByText("Minder hiervan")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Zelf typen" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Naar de chat" })).toBeNull();
		expect(screen.queryByText(/Uitleg/)).toBeNull();
	});
});

describe("Voor jou: de mailkaart met samenvattingen", () => {
	const mailItem = () =>
		item({
			projectId: "assistent", projectName: "Assistent", sessionId: "system", id: "mail-understood",
			title: "Mail die iets van je vraagt", detail: "Karin Jansen vraagt iets van je\nBakker wil betaald worden\nOpen je mail om te kijken.", options: [],
		});
	const row = (sender: string, category: string, summary?: string, minute = 0) => ({
		sender, category, text: `${sender}: ${category}`, ...(summary ? { summary } : {}), receivedAt: `2027-01-05T09:${String(minute).padStart(2, "0")}:00Z`,
	});

	it("toont per mail die iets vraagt een rij: afzender vet, samenvatting eronder, en de regels uit de code niet", async () => {
		signedIn();
		fakePc({
			...stand([mailItem()]),
			"GET /api/v1/mail/understood": {
				mails: [
					row("Karin Jansen", "ask", "Karin wil de offerte voor vrijdag.", 5),
					row("Bakker", "pay", "Factuur 2027-003 staat open.", 4),
					row("Catering", "delivery", "De bestelling komt maandag.", 3),
					row("Piet", "info", "Alleen de nieuwsbrief.", 2),
				],
			},
		});
		renderApp();
		expect(await screen.findByText(/Karin wil de offerte voor vrijdag/)).toBeInTheDocument();
		expect(screen.getByText("Karin Jansen").tagName).toBe("B");
		expect(screen.getByText(/Factuur 2027-003/)).toBeInTheDocument();
		// Levering en alleen-informatie horen niet op de kaart.
		expect(screen.queryByText(/De bestelling komt maandag/)).toBeNull();
		expect(screen.queryByText(/nieuwsbrief/)).toBeNull();
		// De regels uit de code staan er niet dubbel bij.
		expect(screen.queryByText(/Open je mail om te kijken/)).toBeNull();
		expect(screen.getByText("Samenvatting door Claude gemaakt")).toBeInTheDocument();
	});

	it("laat hooguit 5 rijen zien en zegt hoeveel er nog zijn", async () => {
		signedIn();
		fakePc({
			...stand([mailItem()]),
			"GET /api/v1/mail/understood": { mails: Array.from({ length: 7 }, (_, i) => row(`Afzender ${i + 1}`, "ask", `Vraag ${i + 1}`, 30 - i)) },
		});
		renderApp();
		expect(await screen.findByText("Vraag 5")).toBeInTheDocument();
		expect(screen.queryByText("Vraag 6")).toBeNull();
		expect(screen.getByText("en nog 2 andere")).toBeInTheDocument();
	});

	it("toont de regels uit de code met regeleinden als er geen samenvattingen zijn", async () => {
		signedIn();
		fakePc({ ...stand([mailItem()]), "GET /api/v1/mail/understood": { mails: [row("Karin Jansen", "ask")] } });
		const { container } = renderApp();
		expect(await screen.findByText(/Open je mail om te kijken/)).toBeInTheDocument();
		expect(container.querySelector(".pwa-card-lines")).not.toBeNull();
		expect(screen.queryByText("Samenvatting door Claude gemaakt")).toBeNull();
	});

	it("laat een andere kaart zonder samenvatting en vraagt de route dan niet", async () => {
		signedIn();
		const calls = fakePc(stand([item({ id: "a" })]));
		renderApp();
		await screen.findByText(/Welke provider|Logo|Merge/i).catch(() => undefined);
		expect(calls.some((call) => call.path === "/api/v1/mail/understood")).toBe(false);
	});
});
