import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { announceUpdate, resetUpdateNotice } from "./lib/app-notices";
import { writeView } from "./lib/view-state";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, renderApp, standItem } from "./test-pc";

cleanPhone();

const withLink = (link: string) => ({
	...baseRoutes,
	"GET /api/v1/stand": { items: [standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "q1", title: "Bekijk dit", options: [], category: "test", link })], auto: [] },
});

describe("links in een kaart", () => {
	it("opent een gewone link in een nieuw tabblad", async () => {
		signedIn();
		fakePc(withLink("https://example.com/pagina"));
		renderApp();
		const link = await screen.findByRole("link", { name: "Open de link" });
		expect(link).toHaveAttribute("href", "https://example.com/pagina");
		expect(link).toHaveAttribute("target", "_blank");
		expect(link.getAttribute("rel")).toContain("noopener");
	});

	it("opent een pagina die op je pc draait via het privénetwerk: eerst een tabblad, dan de pagina", async () => {
		signedIn();
		const tab = { closed: false, close: vi.fn(), document: { title: "", body: { textContent: "" } }, location: { replace: vi.fn() } };
		const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
		const calls = fakePc({ ...withLink("http://localhost:3000/start"), "POST /api/v1/phone-links/share": { origin: "https://pc.example.net:23000" } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Bekijk de pagina" }));

		await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith("https://pc.example.net:23000/start"));
		expect(open).toHaveBeenCalledWith("about:blank", "_blank");
		expect(calls.find((call) => call.path === "/api/v1/phone-links/share")?.body).toEqual({ port: 3000 });
		open.mockRestore();
	});

	it("laat je de pagina met een tik openen als de browser geen tabblad geeft", async () => {
		signedIn();
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		fakePc({ ...withLink("http://localhost:3000/"), "POST /api/v1/phone-links/share": { origin: "https://pc.example.net:23000" } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Bekijk de pagina" }));
		const sheet = await screen.findByRole("dialog");
		expect(within(sheet).getByRole("link")).toHaveAttribute("href", "https://pc.example.net:23000/");
		open.mockRestore();
	});

	it("legt uit waarom een pagina niet opent", async () => {
		signedIn();
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		fakePc({ ...withLink("http://localhost:3000/"), "POST /api/v1/phone-links/share": () => errorReply(409, "NOTHING_RUNNING", "x") });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Bekijk de pagina" }));
		expect(await screen.findByText("Er draait niets op poort 3000 op je pc.")).toBeInTheDocument();
		open.mockRestore();
	});

	it("opent een link naar een chat in de app", async () => {
		signedIn();
		fakePc(withLink("ao://sessions/kas/kas-orch"));
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Open de chat" }));
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		expect(await screen.findByText("Twee dingen wachten op review.")).toBeInTheDocument();
	});
});

describe("terugkomen in de app", () => {
	it("zet je terug in de chat waar je was, en op de tab waar je was", async () => {
		signedIn();
		writeView({ tab: "chats", chat: { sessionId: "kas-orch", title: "Kassa" } });
		fakePc({ ...baseRoutes });
		renderApp();
		const chat = await screen.findByRole("dialog", { name: "Kassa" });
		expect(await within(chat).findByText("Twee dingen wachten op review.")).toBeInTheDocument();
		await userEvent.click(within(chat).getByRole("button", { name: "Terug" }));
		expect(await screen.findByLabelText("Zoek een chat")).toBeInTheDocument();
	});

	it("begint weer op Voor jou na veel uren weg", async () => {
		signedIn();
		writeView({ tab: "chats", chat: { sessionId: "kas-orch" } }, Date.now() - 7 * 60 * 60 * 1000);
		fakePc({ ...baseRoutes });
		renderApp();
		expect(await screen.findByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("niet bereikbaar en nieuwe versie", () => {
	it("zegt dat je pc niet bereikbaar is, en dat je telefoon geen verbinding heeft", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/projects": () => errorReply(503, "DOWN", "x") });
		renderApp();
		expect(await screen.findByText(/Je pc is niet bereikbaar\./)).toBeInTheDocument();

		vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
		act(() => {
			window.dispatchEvent(new Event("offline"));
		});
		expect(await screen.findByText(/Je telefoon heeft geen verbinding/)).toBeInTheDocument();
		vi.restoreAllMocks();
	});

	it("laat oude gegevens herkennen met het tijdstip van de laatste stand", async () => {
		signedIn();
		let down = false;
		fakePc({ ...baseRoutes, "GET /api/v1/projects": () => (down ? errorReply(503, "DOWN", "x") : { projects: [] }) });
		renderApp();
		await screen.findByRole("heading", { name: "Welke provider?" });
		down = true;
		const bar = screen.getByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		await userEvent.click(within(bar).getByRole("button", { name: /Voor jou/ }));
		expect((await screen.findAllByText(/Dit is de laatste stand van \d{1,2}:\d{2}/, undefined, { timeout: 4000 })).length).toBeGreaterThan(0);
		// De oude kaart blijft staan: je ziet wat je laatst wist.
		expect(screen.getByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
	});

	it("biedt een nieuwe versie aan zonder vanzelf te herladen, en laat je 'Later' zeggen", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		await screen.findByRole("heading", { name: "Welke provider?" });
		act(() => announceUpdate());
		expect(await screen.findByText("Er is een nieuwe versie van Ayo.")).toBeInTheDocument();
		await userEvent.click(within(screen.getByText("Er is een nieuwe versie van Ayo.").parentElement as HTMLElement).getByRole("button", { name: "Later" }));
		expect(screen.queryByText("Er is een nieuwe versie van Ayo.")).toBeNull();
		act(() => resetUpdateNotice());
	});
});
