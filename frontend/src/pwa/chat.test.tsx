import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, fileReply, message, renderApp, snapshot, standItem } from "./test-pc";

cleanPhone();

const SEND = "POST /api/v1/sessions/kas-orch/conversation/messages";
const CHAT = "GET /api/v1/sessions/kas-orch/conversation";

async function openChat() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }));
	return screen.findByRole("dialog", { name: "Kassa" });
}

describe("Chats", () => {
	it("toont een chat per project met het laatste bericht, en zoekt", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/orchestrators": { sessions: [
			{ ...(baseRoutes["GET /api/v1/orchestrators"].sessions[0] as object) },
			{ ...(baseRoutes["GET /api/v1/orchestrators"].sessions[0] as object), id: "reis-orch", projectId: "reis", displayName: "Reisplanner" },
		] }, "GET /api/v1/sessions/reis-orch/conversation": snapshot([message(1, "assistant", "De kaart laadt nu sneller.")]) });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));

		expect(await screen.findByText("Twee dingen wachten op review.")).toBeInTheDocument();
		expect(await screen.findByText("De kaart laadt nu sneller.")).toBeInTheDocument();
		await userEvent.type(screen.getByLabelText("Zoek een chat"), "reis");
		expect(screen.queryByRole("button", { name: /Kassa/ })).toBeNull();
		expect(screen.getByRole("button", { name: /Reisplanner/ })).toBeInTheDocument();
	});

	it("blijft vlot met 100 chats: ze staan er allemaal en zoeken vindt er meteen één", async () => {
		signedIn();
		const base = baseRoutes["GET /api/v1/orchestrators"].sessions[0] as object;
		const sessions = Array.from({ length: 100 }, (_, index) => ({ ...base, id: `p${index}-orch`, projectId: `p${index}`, displayName: `Project ${index}` }));
		fakePc({ ...baseRoutes, "GET /api/v1/orchestrators": { sessions } });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		expect(await screen.findAllByRole("button", { name: /^Project \d+/ })).toHaveLength(100);
		await userEvent.type(screen.getByLabelText("Zoek een chat"), "Project 77");
		expect(screen.getAllByRole("button", { name: /^Project \d+/ })).toHaveLength(1);
	});

	it("zegt het als niets past bij de zoekopdracht", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		await userEvent.type(await screen.findByLabelText("Zoek een chat"), "zzzz");
		expect(await screen.findByText(/Niets gevonden/i)).toBeInTheDocument();
	});
});

describe("een chat", () => {
	it("toont de berichten met opmaak en markeert hem als gelezen", async () => {
		signedIn();
		fakePc({ ...baseRoutes, [CHAT]: snapshot([message(1, "user", "Status?"), message(2, "assistant", "Er zijn **twee** dingen:\n\n- een\n- twee")]) });
		renderApp();
		const chat = await openChat();
		expect(await within(chat).findByText("twee", { selector: "strong" })).toBeInTheDocument();
		expect(within(chat).getAllByRole("listitem")).toHaveLength(2);
		expect(window.localStorage.getItem("ao.pwa.seen")).toContain("kas-orch");
	});

	it("opent een lange chat op de nieuwste berichten, en zet de oudere er in rustige momenten bij", async () => {
		signedIn();
		const long = Array.from({ length: 2000 }, (_, index) => message(index + 1, index % 2 ? "assistant" : "user", `Bericht ${index + 1}`));
		fakePc({ ...baseRoutes, [CHAT]: snapshot(long) });
		renderApp();
		const chat = await openChat();
		expect(await within(chat).findByText("Bericht 2000")).toBeInTheDocument();
		expect(within(chat).queryByText("Bericht 1")).toBeNull();
		const first = within(chat).queryAllByText(/^Bericht \d+$/).length;
		expect(first).toBeLessThan(40);
		await waitFor(() => expect(within(chat).queryAllByText(/^Bericht \d+$/).length).toBeGreaterThan(first), { timeout: 4000 });
	});

	it("verstuurt een bericht, toont het meteen en maakt het vak leeg", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [SEND]: {} });
		renderApp();
		const chat = await openChat();
		await userEvent.type(await within(chat).findByLabelText("Bericht"), "Ga door met Mollie");
		await userEvent.click(within(chat).getByRole("button", { name: "Verstuur" }));

		await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/conversation/messages"))).toHaveLength(1));
		expect(calls.find((call) => call.path.endsWith("/conversation/messages"))?.body).toMatchObject({ text: "Ga door met Mollie" });
		expect(within(chat).getByLabelText("Bericht")).toHaveValue("");
	});

	it("houdt de tekst en zegt het in gewone woorden als een bericht niet aankomt", async () => {
		signedIn();
		fakePc({ ...baseRoutes, [SEND]: () => errorReply(500, "BOOM", "stack trace at line 4") });
		renderApp();
		const chat = await openChat();
		await userEvent.type(await within(chat).findByLabelText("Bericht"), "Dit moet blijven");
		await userEvent.click(within(chat).getByRole("button", { name: "Verstuur" }));

		expect(await within(chat).findByRole("alert")).toHaveTextContent("Je bericht is niet verstuurd");
		expect(within(chat).getByRole("alert")).not.toHaveTextContent(/stack trace/);
		expect(within(chat).getByLabelText("Bericht")).toHaveValue("Dit moet blijven");
		expect(within(chat).getByRole("button", { name: "Opnieuw" })).toBeInTheDocument();
	});

	it("bewaart wat je typte per chat, ook na terug en na opnieuw openen", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		let chat = await openChat();
		await userEvent.type(await within(chat).findByLabelText("Bericht"), "half af");
		await userEvent.click(within(chat).getByRole("button", { name: "Terug" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Kassa" })).toBeNull());
		await userEvent.click(screen.getByRole("button", { name: /Kassa/ }));
		chat = await screen.findByRole("dialog", { name: "Kassa" });
		expect(within(chat).getByLabelText("Bericht")).toHaveValue("half af");
	});

	it("stuurt foto's en bestanden mee, en laat ze weghalen", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [SEND]: {}, "POST /api/v1/sessions/kas-orch/attachments": { paths: ["uploads/notities.txt"] } });
		renderApp();
		const chat = await openChat();
		await within(chat).findByLabelText("Bericht");
		const picker = chat.querySelector<HTMLInputElement>("input[type=file]")!;
		await userEvent.upload(picker, [new File(["a"], "een.png", { type: "image/png" }), new File(["b"], "twee.png", { type: "image/png" }), new File(["tekst"], "notities.txt", { type: "text/plain" })]);
		await waitFor(() => expect(within(chat).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(3));
		await userEvent.click(within(chat).getByRole("button", { name: "Foto 1 verwijderen" }));
		await userEvent.click(within(chat).getByRole("button", { name: "Verstuur" }));

		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/conversation/messages"))).toBe(true));
		const sent = calls.find((call) => call.path.endsWith("/conversation/messages"))!.body as { text: string; attachments?: unknown[] };
		expect(sent.attachments).toHaveLength(1);
		expect(sent.text).toContain("uploads/notities.txt");
		expect(calls.some((call) => call.path.endsWith("/attachments"))).toBe(true);
	});

	it("maakt van een geplakte schermafbeelding een foto", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		const chat = await openChat();
		const box = await within(chat).findByLabelText("Bericht");
		const file = new File(["x"], "scherm.png", { type: "image/png" });
		box.focus();
		await userEvent.paste({ files: [file], items: [], types: ["Files"], getData: () => "" } as unknown as DataTransfer);
		await waitFor(() => expect(within(chat).getByRole("button", { name: "Foto 1 verwijderen" })).toBeInTheDocument());
	});

	it("laat bijlagen van een bericht zien als foto en als bestand, en opent het bestand", async () => {
		signedIn();
		const text = "Kijk maar.\n\nBijlagen:\n- uploads/schets.png\n- uploads/notitie.md";
		fakePc({ ...baseRoutes, [CHAT]: snapshot([message(1, "assistant", text)]),
			"GET /api/v1/sessions/kas-orch/workspace/file": { content: "# Notitie\n\nHallo", binary: false, size: 16 },
			"GET /api/v1/sessions/kas-orch/workspace/file/blob": (() => fileReply("png", "image/png")),
			"GET /api/v1/sessions/kas-orch/workspace/files": { files: [] } });
		renderApp();
		const chat = await openChat();
		const row = await within(chat).findByRole("button", { name: /notitie\.md/ });
		await userEvent.click(row);
		const page = await screen.findByRole("dialog", { name: "notitie.md" });
		expect(await within(page).findByRole("heading", { name: "Notitie" })).toBeInTheDocument();
	});

	it("zegt dat de chat weg is bij een 404", async () => {
		signedIn();
		fakePc({ ...baseRoutes, [CHAT]: () => errorReply(404, "SESSION_NOT_FOUND", "weg") });
		renderApp();
		const chat = await openChat();
		expect(await within(chat).findByText("Deze chat bestaat niet meer.")).toBeInTheDocument();
	});

	it("laat je stoppen terwijl hij werkt", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [CHAT]: { ...snapshot([message(1, "user", "Doe het")]), controller: "busy" }, "POST /api/v1/sessions/kas-orch/conversation/interrupt": {} });
		renderApp();
		const chat = await openChat();
		await userEvent.click(await within(chat).findByRole("button", { name: "Stop" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/conversation/interrupt"))).toBe(true));
	});

	it("zet de antwoordknoppen bij het bericht waar de kaart bij hoort, met de titel van de kaart", async () => {
		signedIn();
		const turn = (entry: ReturnType<typeof message>, turnId: string) => ({ ...entry, turnId });
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", sourceSessionId: "kas-orch", sourceTurnId: "t1", id: "q1", title: "Welke provider?", options: [{ label: "Mollie", recommended: true }, { label: "Stripe", recommended: false }] })], auto: [] },
			[CHAT]: snapshot([turn(message(1, "user", "Status?"), "t1"), turn(message(2, "assistant", "Twee dingen wachten op review."), "t1")]),
			"POST /api/v1/stand/projects/kas/items/q1/answer": {},
		});
		renderApp();
		const chat = await openChat();
		const card = await within(chat).findByRole("group", { name: "Kaart: Welke provider?" });
		expect(within(card).getByText("Welke provider?")).toBeInTheDocument();
		const group = within(card).getByRole("group", { name: "Antwoord op: Welke provider?" });
		await userEvent.click(within(group).getByRole("button", { name: "Stripe" }));
		expect(await screen.findByText("Verstuurd: Stripe")).toBeInTheDocument();
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/answer"))).toBe(true), { timeout: 6500 });
		expect(calls.find((call) => call.path.endsWith("/answer"))?.body).toMatchObject({ kind: "option", option: 1 });
	});

	it("zet geen knoppen onder een bericht als niet zeker is bij welk bericht de kaart hoort; de kaart zelf opent de hele kaart", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		const chat = await openChat();
		const card = await within(chat).findByRole("group", { name: "Kaart: Welke provider?" });
		expect(within(chat).queryByRole("group", { name: /Antwoord op/ })).not.toBeInTheDocument();
		expect(within(chat).queryByRole("button", { name: "Stripe" })).not.toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: /Welke provider\?/ }));
		const page = await screen.findByRole("dialog", { name: "Kiezen" });
		expect(within(page).getByRole("button", { name: "Stripe" })).toBeInTheDocument();
	});

	it("zegt dat je pc niet bereikbaar is en verstuurt dan niets", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [SEND]: {} });
		renderApp();
		const chat = await openChat();
		await userEvent.type(await within(chat).findByLabelText("Bericht"), "hallo");
		Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
		window.dispatchEvent(new Event("offline"));
		await userEvent.click(within(chat).getByRole("button", { name: "Verstuur" }));
		expect(await screen.findByText(/Er is niets verstuurd/)).toBeInTheDocument();
		expect(calls.some((call) => call.path.endsWith("/conversation/messages"))).toBe(false);
		Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
	});
});

