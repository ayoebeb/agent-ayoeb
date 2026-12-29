import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, renderApp } from "./test-pc";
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
		expect(error.mock.calls.map((call) => String(call[0]).slice(0, 160))).toEqual([]);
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
	it("staat bij de kaart zelf, met Opnieuw en een kruisje, en niet als melding over de knoppen", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [ANSWER]: () => errorReply(500, "BOOM", "kapot") });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Mollie" }, SLOW));
		const alert = await screen.findByRole("alert", {}, { timeout: 9000 });
		expect(alert).toHaveTextContent("Versturen is niet gelukt: Mollie");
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
