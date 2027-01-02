import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { fakePc, message, renderApp, snapshot, standItem } from "./test-pc";

cleanPhone();

const CHAT = "GET /api/v1/sessions/assist-1/conversation";
const state = (over: Record<string, unknown> = {}) => ({
	enabled: true, running: true, sessionId: "assist-1", memoryFolder: "", model: "claude-sonnet-5-5", effort: "", dailyRunCap: 12,
	use: { day: "2027-01-05", automatic: 0, owner: 0, cap: 12, nearLimit: false }, notes: [], ...over,
});
const off = () => state({ enabled: false, running: false, sessionId: undefined });

async function toAssistent() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Assistent/ }));
}
async function openAbout() {
	await userEvent.click(await screen.findByRole("button", { name: "Over je assistent" }));
	return screen.findByRole("dialog", { name: "Over je assistent" });
}

describe("Tabblad Assistent", () => {
	it("is het gesprek zelf: een grote titel, de chat met zijn invoervak, geen los vak en geen 'Open de chat'", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(), [CHAT]: snapshot([message(1, "user", "Wat staat er open?"), message(2, "assistant", "Twee kaarten.")]) });
		renderApp();
		await toAssistent();
		expect(await screen.findByText("Twee kaarten.")).toBeInTheDocument();
		expect(screen.getByRole("heading", { level: 1, name: "Assistent" })).toBeInTheDocument();
		expect(screen.getByLabelText("Bericht")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Foto maken of kiezen" })).toBeInTheDocument();
		expect(screen.queryByLabelText("Iets doorgeven")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open de chat" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Zet uit" })).not.toBeInTheDocument();
	});

	it("vraagt je pc niets over het gesprek zolang het tabblad verborgen is", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(), [CHAT]: snapshot([message(1, "user", "Hoi")]) });
		renderApp();
		await toAssistent();
		await screen.findByText("Hoi");
		const bar = screen.getByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		const asked = () => calls.filter((call) => call.path === "/api/v1/sessions/assist-1/conversation").length;
		const before = asked();
		await new Promise((resolve) => setTimeout(resolve, 3200));
		expect(asked()).toBe(before);
	});

	it("heeft nog steeds vier tabbladen", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(), [CHAT]: snapshot([]) });
		renderApp();
		await toAssistent();
		const bar = screen.getByRole("navigation", { name: "Hoofdmenu" });
		expect(within(bar).getAllByRole("button").map((button) => button.textContent?.replace(/\d+$/, ""))).toEqual(["Voor jou", "Chats", "Assistent", "Projecten"]);
	});

	it("laat uit een korte, vriendelijke pagina zien met één knop en drie regels, en geen lege chat", async () => {
		signedIn();
		let current = off();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": () => current,
			"PUT /api/v1/assistant": (call: { body?: Record<string, unknown> }) => {
				current = state({ enabled: call.body?.enabled });
				return current;
			},
			[CHAT]: snapshot([]),
		});
		renderApp();
		await toAssistent();
		expect(await screen.findByText("Je assistent staat uit")).toBeInTheDocument();
		expect(screen.getAllByRole("listitem")).toHaveLength(3);
		expect(screen.queryByLabelText("Bericht")).not.toBeInTheDocument();
		const primary = screen.getAllByRole("button").filter((button) => button.hasAttribute("data-p"));
		expect(primary.map((button) => button.textContent)).toEqual(["Zet aan"]);
		expect(screen.queryByRole("button", { name: "Zet uit" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Zet aan" }));
		expect(await screen.findByLabelText("Bericht")).toBeInTheDocument();
		expect(calls.find((call) => call.method === "PUT" && call.path === "/api/v1/assistant")?.body).toEqual({ enabled: true });
		expect(screen.queryByText("Je assistent staat uit")).not.toBeInTheDocument();
	});

	it("laat aan met een leeg gesprek drie voorbeelden zien die alleen het vak vullen", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(), [CHAT]: snapshot([]), "POST /api/v1/assistant/capture": { repeated: false } });
		renderApp();
		await toAssistent();
		const examples = await screen.findByRole("group", { name: "Voorbeelden" });
		expect(within(examples).getAllByRole("button").map((button) => button.textContent)).toEqual(["Wat staat er open?", "Onthoud dat", "Maak een foto van een bon"]);
		await userEvent.click(within(examples).getByRole("button", { name: "Wat staat er open?" }));
		expect(screen.getByLabelText("Bericht")).toHaveValue("Wat staat er open?");
		await userEvent.click(within(examples).getByRole("button", { name: "Onthoud dat" }));
		expect(screen.getByLabelText("Bericht")).toHaveValue("Onthoud dat ");
		expect(calls.some((call) => call.method === "POST")).toBe(false);
	});

	it("laat de voorbeelden weg zodra er een gesprek is", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(), [CHAT]: snapshot([message(1, "user", "Hoi")]) });
		renderApp();
		await toAssistent();
		await screen.findByText("Hoi");
		expect(screen.queryByRole("group", { name: "Voorbeelden" })).not.toBeInTheDocument();
	});

	it("zegt het als het limiet bijna bereikt is, in het gesprek en in het blad", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/assistant": state({ use: { day: "d", automatic: 2, owner: 1, cap: 12, nearLimit: true } }), [CHAT]: snapshot([message(1, "user", "Hoi")]) });
		renderApp();
		await toAssistent();
		expect(await screen.findByText(/Alleen wat dringend is gaat door/)).toBeInTheDocument();
		const about = await openAbout();
		expect(within(about).getByText("Vandaag: 2 van 12 keer uit zichzelf, 1 keer op jouw vraag.")).toBeInTheDocument();
	});
});

describe("Over je assistent", () => {
	it("heeft één knop rechtsboven die het blad opent, met de schakelaar, het gebruik van vandaag en wat op je pc staat", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/assistant": state({ use: { day: "d", automatic: 3, owner: 0, cap: 12, nearLimit: false } }), [CHAT]: snapshot([]) });
		renderApp();
		await toAssistent();
		const about = await openAbout();
		expect(within(about).getByRole("switch", { name: "Assistent aan" })).toBeChecked();
		expect(within(about).getByText("Vandaag: 3 van 12 keer uit zichzelf.")).toBeInTheDocument();
		expect(within(about).getByText(/stel je in op je pc/)).toBeInTheDocument();
		expect(within(about).getByText("Nog niets onthouden.")).toBeInTheDocument();
	});

	it("zet hem uit met de schakelaar", async () => {
		signedIn();
		let current = state();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": () => current,
			"PUT /api/v1/assistant": (call: { body?: Record<string, unknown> }) => {
				current = state({ enabled: call.body?.enabled });
				return current;
			},
			[CHAT]: snapshot([]),
		});
		renderApp();
		await toAssistent();
		const about = await openAbout();
		await userEvent.click(within(about).getByRole("switch", { name: "Assistent aan" }));
		await waitFor(() => expect(within(about).getByRole("switch", { name: "Assistent aan" })).not.toBeChecked());
		expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ enabled: false });
	});

	it("laat in leesbare regels zien wat hij onthoudt, en laat je er één vergeten met Ongedaan maken", async () => {
		signedIn();
		const notes = [{ id: "n1", text: "Vrijdag ben ik vrij en dan wil ik geen meldingen", createdAt: "2027-01-01T10:00:00Z" }, { id: "n2", text: "Korte berichten", createdAt: "2027-01-01T11:00:00Z" }];
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state({ notes }), [CHAT]: snapshot([]), "DELETE /api/v1/assistant/notes/n1": () => state({ notes: notes.slice(1) }) });
		renderApp();
		await toAssistent();
		const about = await openAbout();
		expect(within(about).getByText("Vrijdag ben ik vrij en dan wil ik geen meldingen")).toBeInTheDocument();
		await userEvent.click(within(about).getByRole("button", { name: "Vergeet: Vrijdag ben ik vrij en dan wil ik geen meldingen" }));
		expect(within(about).queryByText(/Vrijdag ben ik vrij/)).not.toBeInTheDocument();
		await userEvent.click(await screen.findByRole("button", { name: "Ongedaan maken" }));
		expect(await within(about).findByText(/Vrijdag ben ik vrij/)).toBeInTheDocument();
		expect(calls.some((call) => call.method === "DELETE")).toBe(false);
	});

	it("stuurt het vergeten van één regel pas na de vijf seconden naar je pc", async () => {
		signedIn();
		const notes = [{ id: "n1", text: "Vrijdag vrij", createdAt: "2027-01-01T10:00:00Z" }, { id: "n2", text: "Korte berichten", createdAt: "2027-01-01T11:00:00Z" }];
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state({ notes }), [CHAT]: snapshot([]), "DELETE /api/v1/assistant/notes/n1": () => state({ notes: notes.slice(1) }) });
		renderApp();
		await toAssistent();
		const about = await openAbout();
		await userEvent.click(within(about).getByRole("button", { name: "Vergeet: Vrijdag vrij" }));
		expect(calls.some((call) => call.method === "DELETE")).toBe(false);
		await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/v1/assistant/notes/n1")).toBe(true), { timeout: 6500 });
		expect(within(about).getByText("Korte berichten")).toBeInTheDocument();
	});

	it("vraagt eerst om een bevestiging voor alles vergeten, en laat je ook nee zeggen", async () => {
		signedIn();
		let notes = [{ id: "n1", text: "a", createdAt: "2027-01-01T10:00:00Z" }, { id: "n2", text: "b", createdAt: "2027-01-01T11:00:00Z" }];
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": () => state({ notes }),
			"DELETE /api/v1/assistant/notes": () => {
				notes = [];
				return state({ notes });
			},
			[CHAT]: snapshot([]),
		});
		renderApp();
		await toAssistent();
		const about = await openAbout();
		await userEvent.click(within(about).getByRole("button", { name: "Vergeet alles" }));
		expect(calls.some((call) => call.method === "DELETE")).toBe(false);
		await userEvent.click(within(about).getByRole("button", { name: "Nee, laat staan" }));
		expect(within(about).getByRole("button", { name: "Vergeet alles" })).toBeInTheDocument();
		await userEvent.click(within(about).getByRole("button", { name: "Vergeet alles" }));
		await userEvent.click(within(about).getByRole("button", { name: "Ja, vergeet alles" }));
		expect(await within(about).findByText("Nog niets onthouden.")).toBeInTheDocument();
		expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
	});
});

describe("Kaarten van je assistent", () => {
	const card = standItem({ projectId: "__assistant__", projectName: "", sessionId: "assist-1", sourceSessionId: "assist-1", id: "c1", title: "Bel de loodgieter", who: "", options: [] });

	it("laten 'Assistent' zien als afzender in Voor jou, en nooit de interne naam", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [card], auto: [] }, "GET /api/v1/assistant": state() });
		renderApp();
		const shown = await screen.findByRole("article");
		expect(within(shown).getByText("Bel de loodgieter")).toBeInTheDocument();
		expect(within(shown).getByText("Assistent")).toBeInTheDocument();
		expect(screen.queryByText(/__assistant__/)).not.toBeInTheDocument();
	});

	it("laten 'Assistent' zien als afzender in Doorlopen", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [card, { ...card, id: "c2", title: "Bon bewaren" }], auto: [] }, "GET /api/v1/assistant": state() });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /Loop ze door/ }));
		const deck = await screen.findByRole("dialog", { name: "Doorlopen" });
		await waitFor(() => expect(within(deck).getAllByText("Assistent").length).toBeGreaterThan(0));
		expect(within(deck).queryByText(/__assistant__/)).not.toBeInTheDocument();
	});

	it("brengen 'Naar de chat' naar het tabblad Assistent, niet naar een tweede chat", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [card], auto: [] }, "GET /api/v1/assistant": state(), [CHAT]: snapshot([message(1, "assistant", "Goedemorgen")]) });
		renderApp();
		const article = await screen.findByRole("article");
		await userEvent.click(within(article).getByRole("button", { name: "Naar de chat" }));
		expect(await screen.findByText("Goedemorgen")).toBeInTheDocument();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("heading", { level: 1, name: "Assistent" })).toBeVisible();
	});
});
