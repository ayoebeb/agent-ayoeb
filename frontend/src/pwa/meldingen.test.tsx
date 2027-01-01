import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, PASSWORD, signedIn } from "./test-app";
import { ENDPOINT, installPhone, SERVER_KEY_TEXT, type FakePhone } from "./test-push";
import { fakePc, renderApp, standItem } from "./test-pc";

cleanPhone();

const pushRoutes = {
	"GET /api/v1/webpush/config": { available: true, publicKey: SERVER_KEY_TEXT },
	"POST /api/v1/webpush/subscription": { id: "s1", quietFrom: "23:00", quietTo: "07:30", timezone: "Europe/Amsterdam" },
	"POST /api/v1/webpush/subscription/remove": { removed: true },
	"POST /api/v1/webpush/test": { outcome: "delivered" },
	"POST /api/v1/webpush/viewing": { subscribed: true },
};

let phone: FakePhone;
beforeEach(() => window.history.replaceState({}, "", "/m/"));
afterEach(() => {
	cleanup();
	phone?.restore();
});

async function openSheet() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Verbonden met je pc/ }));
	return screen.findByRole("dialog", { name: "Verbinding" });
}

const meldingen = (sheet: HTMLElement) => within(sheet).findByRole("switch", { name: "Meldingen" });

describe("de schakelaar voor meldingen", () => {
	it("zegt dat Ayo eerst op het beginscherm moet staan, en vraagt nergens toestemming", async () => {
		phone = installPhone({ installed: false });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();

		const toggle = await meldingen(sheet);
		expect(toggle).toBeDisabled();
		expect(within(sheet).getByText(/pas als Ayo op je beginscherm staat/)).toBeInTheDocument();
		expect(phone.asked).toBe(0);
	});

	it("zegt dat meldingen in de instellingen van de telefoon uitstaan als ze geblokkeerd zijn", async () => {
		phone = installPhone({ permission: "denied" });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();

		expect(await meldingen(sheet)).toBeDisabled();
		expect(within(sheet).getByText(/staan uit in de instellingen van je telefoon/)).toBeInTheDocument();
	});

	it("vraagt pas om toestemming als je op de schakelaar tikt en meldt de telefoon dan aan bij je pc", async () => {
		phone = installPhone();
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();
		const toggle = await meldingen(sheet);
		expect(toggle).toHaveAttribute("aria-checked", "false");
		expect(within(sheet).getByText(/^Uit\./)).toBeInTheDocument();
		// Openen van het scherm vraagt niets.
		expect(phone.asked).toBe(0);
		expect(calls.some((call) => call.path.startsWith("/api/v1/webpush"))).toBe(false);

		await userEvent.click(toggle);

		await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
		expect(phone.asked).toBe(1);
		expect(phone.subscribeCalls).toHaveLength(1);
		expect(phone.subscribeCalls[0]?.userVisibleOnly).toBe(true);
		const sent = calls.find((call) => call.method === "POST" && call.path === "/api/v1/webpush/subscription");
		expect(sent?.body).toMatchObject({ endpoint: ENDPOINT, keys: { p256dh: "cDI1NmRo", auth: "YXV0aA" }, quietFrom: "23:00", quietTo: "07:30" });
		expect(String(sent?.body?.appUrl)).toMatch(/\/m\/$/);
		expect(String(sent?.body?.timezone)).not.toBe("");
		expect(sent?.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
		expect(within(sheet).getByText(/^Aan\./)).toBeInTheDocument();
	});

	it("blijft uit en zegt waarom als je geen toestemming geeft", async () => {
		phone = installPhone({ answer: "denied" });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();

		await userEvent.click(await meldingen(sheet));

		await waitFor(() => expect(within(sheet).getByText(/staan uit in de instellingen van je telefoon/)).toBeInTheDocument());
		expect(phone.subscribeCalls).toHaveLength(0);
		expect(calls.some((call) => call.path === "/api/v1/webpush/subscription")).toBe(false);
	});

	it("stuurt een proefmelding naar deze telefoon", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();
		expect(await meldingen(sheet)).toHaveAttribute("aria-checked", "true");

		await userEvent.click(within(sheet).getByRole("button", { name: "Stuur een proefmelding" }));

		await screen.findByText(/De proefmelding is verstuurd/);
		expect(calls.find((call) => call.path === "/api/v1/webpush/test")?.body).toEqual({ endpoint: ENDPOINT });
	});

	it("zet meldingen uit: de pc vergeet de telefoon en de telefoon stopt het abonnement", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();
		const toggle = await meldingen(sheet);
		const subscription = phone.subscription!;

		await userEvent.click(toggle);

		await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
		expect(calls.find((call) => call.path === "/api/v1/webpush/subscription/remove")?.body).toEqual({ endpoint: ENDPOINT });
		expect(subscription.unsubscribe).toHaveBeenCalled();
	});

	it("bewaart andere stille uren en geeft ze door aan je pc", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();
		await meldingen(sheet);
		calls.length = 0;

		fireEvent.change(within(sheet).getByLabelText("Van"), { target: { value: "22:15" } });

		await waitFor(() => expect(calls.find((call) => call.path === "/api/v1/webpush/subscription")?.body).toMatchObject({ quietFrom: "22:15", quietTo: "07:30" }));
		expect(window.localStorage.getItem("ayo-quiet-hours")).toBe(JSON.stringify({ from: "22:15", to: "07:30" }));
	});

	it("uitloggen haalt de telefoon van de lijst van je pc", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openSheet();
		await meldingen(sheet);
		const subscription = phone.subscription!;

		await userEvent.click(within(sheet).getByRole("button", { name: "Uitloggen" }));

		await screen.findByLabelText("Wachtwoord");
		const removal = calls.find((call) => call.path === "/api/v1/webpush/subscription/remove");
		expect(removal?.body).toEqual({ endpoint: ENDPOINT });
		// Het bewijs dat het vóór het vergeten van het wachtwoord gebeurde: de aanroep droeg het wachtwoord nog.
		expect(removal?.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
		expect(subscription.unsubscribe).toHaveBeenCalled();
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
	});
});

describe("een melding die je aantikt", () => {
	it("opent precies die kaart, ook als de app dicht was, en haalt de kaart uit het adres", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		window.history.replaceState({}, "", "/m/?kaart=item&p=kas&i=q1");
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();

		const card = await screen.findByRole("dialog", { name: "Kiezen" });
		expect(within(card).getByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		expect(window.location.search).toBe("");
	});

	it("opent de kaart ook als de app al open was (bericht van de service worker)", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await waitFor(() => expect(phone.workerListeners.length).toBeGreaterThan(0));

		act(() => {
			for (const listener of phone.workerListeners) listener({ data: { type: "open-card", search: "?kaart=item&p=kas&i=q1" } } as MessageEvent);
		});

		expect(await screen.findByRole("dialog", { name: "Kiezen" })).toBeInTheDocument();
	});

	it("doet niets met een adres dat geen kaart noemt", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		window.history.replaceState({}, "", "/m/?kaart=item&p=kas");
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();

		await screen.findByRole("navigation", { name: "Hoofdmenu" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("sluit zichzelf als de kaart intussen beantwoord is", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		window.history.replaceState({}, "", "/m/?kaart=item&p=kas&i=weg");
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();

		await screen.findByRole("heading", { name: "Welke provider?" });
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Kiezen" })).toBeNull());
	});

	it("zegt je pc welke kaart open staat, en dat hij dicht is als je hem sluit", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		window.history.replaceState({}, "", "/m/?kaart=item&p=kas&i=q1");
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const card = await screen.findByRole("dialog", { name: "Kiezen" });

		await waitFor(() => expect(calls.find((call) => call.path === "/api/v1/webpush/viewing")?.body).toEqual({ endpoint: ENDPOINT, kind: "item", projectId: "kas", id: "q1" }));

		await userEvent.click(within(card).getByRole("button", { name: "Terug" }));
		await waitFor(() => expect(calls.filter((call) => call.path === "/api/v1/webpush/viewing").at(-1)?.body).toEqual({ endpoint: ENDPOINT, id: "" }));
	});
});

describe("het getal op het app-icoon", () => {
	it("is het aantal dat ook op het tabblad staat", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({
			...baseRoutes,
			...pushRoutes,
			"GET /api/v1/stand": {
				items: [
					standItem({ projectId: "kas", projectName: "Kassa", id: "a", title: "Eerste?" }),
					standItem({ projectId: "kas", projectName: "Kassa", id: "b", title: "Tweede?" }),
				],
				auto: [],
			},
		});
		renderApp();

		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		expect(await within(bar).findByLabelText("2 wachten op jou")).toBeInTheDocument();
		await waitFor(() => expect(phone.badge.at(-1)).toBe(2));
	});

	it("verdwijnt als er niets meer wacht", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes, "GET /api/v1/stand": { items: [], auto: [] } });
		renderApp();

		await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await waitFor(() => expect(phone.badge.at(-1)).toBe("clear"));
	});

	it("blijft weg zolang meldingen niet zijn toegestaan", async () => {
		phone = installPhone({ permission: "default" });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();

		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await within(bar).findByLabelText("1 wachten op jou");
		expect(phone.badge).toEqual([]);
	});
});
