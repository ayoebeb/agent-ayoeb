import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, PASSWORD, signedIn } from "./test-app";
import { fakePc, renderApp } from "./test-pc";

cleanPhone();

describe("inloggen", () => {
	it("vraagt eerst het wachtwoord en bewaart een goed wachtwoord op de telefoon", async () => {
		const calls = fakePc({ ...baseRoutes });
		renderApp();

		await userEvent.type(await screen.findByLabelText("Wachtwoord"), `  ${PASSWORD} `);
		await userEvent.click(screen.getByRole("button", { name: "Verbinden" }));

		await screen.findByRole("navigation", { name: "Hoofdmenu" });
		expect(window.localStorage.getItem("ao.pwa.password")).toBe(PASSWORD);
		expect(calls[0]?.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
	});

	it("zegt het als het wachtwoord niet klopt en bewaart niets", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/orchestrators": { __status: 401 } });
		renderApp();

		await userEvent.type(await screen.findByLabelText("Wachtwoord"), "fout");
		await userEvent.click(screen.getByRole("button", { name: "Verbinden" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(/wachtwoord klopt niet/i);
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
	});

	it("gaat terug naar het wachtwoordscherm als je pc het wachtwoord verandert", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { __status: 401 } });
		renderApp();

		expect(await screen.findByText(/wachtwoord is op je pc veranderd/i)).toBeInTheDocument();
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
	});
});

describe("de tabs", () => {
	it("start op Voor jou, met het aantal dat wacht, en wisselt naar Chats en Projecten", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();

		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		expect(await screen.findByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		expect(within(bar).getByLabelText("1 wachten op jou")).toBeInTheDocument();

		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		expect(await screen.findByLabelText("Zoek een chat")).toBeInTheDocument();

		await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
		expect(await screen.findByRole("button", { name: /Reisplanner/ })).toBeInTheDocument();
	});

	it("laat een tab zien zoals je hem achterliet als je terugkomt", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		const search = await screen.findByLabelText("Zoek een chat");
		await userEvent.type(search, "kas");
		await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
		await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
		expect(screen.getByLabelText("Zoek een chat")).toHaveValue("kas");
	});
});

describe("verbinding", () => {
	it("toont of je pc bereikbaar is en laat je uitloggen", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Verbonden met je pc/ }));
		const sheet = await screen.findByRole("dialog", { name: "Verbinding" });
		await userEvent.click(within(sheet).getByRole("button", { name: "Uitloggen" }));
		await screen.findByLabelText("Wachtwoord");
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
		await waitFor(() => expect(screen.queryByRole("navigation", { name: "Hoofdmenu" })).toBeNull());
	});
});
