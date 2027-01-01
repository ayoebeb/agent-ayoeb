import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseRoutes, cleanPhone, PASSWORD, signedIn } from "./test-app";
import { ENDPOINT, installPhone, SERVER_KEY_TEXT, type FakePhone } from "./test-push";
import { errorReply, fakePc, renderApp, standItem } from "./test-pc";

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

async function toProjecten() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
}

/** Projecten, dan de rij Meldingen: het eigen kleine scherm met de schakelaar. */
async function openMeldingen() {
	await toProjecten();
	await userEvent.click(await screen.findByRole("button", { name: /^Meldingen/ }));
	return screen.findByRole("dialog", { name: "Meldingen" });
}

async function openVerbinding() {
	await toProjecten();
	await userEvent.click(await screen.findByRole("button", { name: /Verbonden met je pc/ }));
	return screen.findByRole("dialog", { name: "Verbinding" });
}

const schakelaar = (sheet: HTMLElement) => within(sheet).findByRole("switch", { name: "Meldingen" });

describe("de rij Meldingen bij Projecten", () => {
	it("staat boven Verbinding en zegt Uit of Aan", async () => {
		phone = installPhone();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		await toProjecten();

		const row = await screen.findByRole("button", { name: /^Meldingen/ });
		await waitFor(() => expect(row).toHaveTextContent("Uit"));
		const connection = screen.getByRole("button", { name: /Verbonden met je pc/ });
		expect(row.compareDocumentPosition(connection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("zegt Aan als meldingen aanstaan", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		await toProjecten();
		await waitFor(() => expect(screen.getByRole("button", { name: /^Meldingen/ })).toHaveTextContent("Aan"));
	});

	it("de schakelaar staat alleen hier, niet meer bij Verbinding", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const connection = await openVerbinding();
		expect(within(connection).queryByRole("switch")).toBeNull();
		expect(within(connection).getByRole("button", { name: "Uitloggen" })).toBeInTheDocument();
	});

	it("de rij verandert meteen in Aan als je de schakelaar omzet", async () => {
		phone = installPhone();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openMeldingen();
		await userEvent.click(await schakelaar(sheet));
		await waitFor(() => expect(phone.subscription).not.toBeNull());
		await userEvent.click(within(sheet).getByRole("button", { name: "Sluiten" }));
		await waitFor(() => expect(screen.getByRole("button", { name: /^Meldingen/ })).toHaveTextContent("Aan"));
	});
});

describe("de schakelaar voor meldingen", () => {
	it("zegt dat Ayo eerst op het beginscherm moet staan, en vraagt nergens toestemming", async () => {
		phone = installPhone({ installed: false });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openMeldingen();

		const toggle = await schakelaar(sheet);
		expect(toggle).toBeDisabled();
		expect(within(sheet).getByText(/pas als Ayo op je beginscherm staat/)).toBeInTheDocument();
		expect(phone.asked).toBe(0);
	});

	it("zegt dat meldingen in de instellingen van de telefoon uitstaan als ze geblokkeerd zijn", async () => {
		phone = installPhone({ permission: "denied" });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openMeldingen();

		expect(await schakelaar(sheet)).toBeDisabled();
		expect(within(sheet).getByText(/staan uit in de instellingen van je telefoon/)).toBeInTheDocument();
	});

	it("vraagt pas om toestemming als je op de schakelaar tikt en meldt de telefoon dan aan bij je pc", async () => {
		phone = installPhone();
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openMeldingen();
		const toggle = await schakelaar(sheet);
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
		const sheet = await openMeldingen();

		await userEvent.click(await schakelaar(sheet));

		await waitFor(() => expect(within(sheet).getByText(/staan uit in de instellingen van je telefoon/)).toBeInTheDocument());
		expect(phone.subscribeCalls).toHaveLength(0);
		expect(calls.some((call) => call.path === "/api/v1/webpush/subscription")).toBe(false);
	});

	it("stuurt een proefmelding naar deze telefoon", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openMeldingen();
		expect(await schakelaar(sheet)).toHaveAttribute("aria-checked", "true");

		await userEvent.click(within(sheet).getByRole("button", { name: "Stuur een proefmelding" }));

		await screen.findByText(/De proefmelding is verstuurd/);
		expect(calls.find((call) => call.path === "/api/v1/webpush/test")?.body).toEqual({ endpoint: ENDPOINT });
	});

	it("zet meldingen uit: de pc vergeet de telefoon en de telefoon stopt het abonnement", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openMeldingen();
		const toggle = await schakelaar(sheet);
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
		const sheet = await openMeldingen();
		await schakelaar(sheet);
		calls.length = 0;

		fireEvent.change(within(sheet).getByLabelText("Van"), { target: { value: "22:15" } });

		await waitFor(() => expect(calls.find((call) => call.path === "/api/v1/webpush/subscription")?.body).toMatchObject({ quietFrom: "22:15", quietTo: "07:30" }));
		expect(window.localStorage.getItem("ayo-quiet-hours")).toBe(JSON.stringify({ from: "22:15", to: "07:30" }));
	});

	it("de invulvelden hebben de eigen stijl van de app en zijn minstens 16 pixels groot", async () => {
		const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "pwa.css"), "utf8");
		const rule = /\.pwa-quiet input \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).toMatch(/appearance: none/);
		expect(rule).toMatch(/border: 0/);
		expect(rule).toMatch(/font-size: max\(16px, 1rem\)/);
	});
});

describe("als je pc de telefoon niet aanneemt", () => {
	it("blijft de schakelaar uit, het abonnement in de telefoon wordt teruggedraaid en de melding is Nederlands", async () => {
		phone = installPhone();
		signedIn();
		fakePc({
			...baseRoutes,
			...pushRoutes,
			"POST /api/v1/webpush/subscription": errorReply(400, "WEBPUSH_INVALID_SUBSCRIPTION", "This subscription is not valid"),
		});
		renderApp();
		const sheet = await openMeldingen();
		const toggle = await schakelaar(sheet);

		await userEvent.click(toggle);

		await screen.findByText(/accepteert deze telefoon niet voor meldingen/);
		expect(screen.queryByText(/This subscription is not valid/)).toBeNull();
		await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
		expect(phone.subscription).toBeNull();
		expect(within(sheet).getByText(/^Uit\./)).toBeInTheDocument();
	});

	it("blijft de schakelaar ook uit als je pc niet te bereiken is", async () => {
		phone = installPhone();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		const pc = globalThis.fetch;
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith("/webpush/subscription") ? Promise.reject(new TypeError("offline")) : pc(input, init)));
		renderApp();
		const sheet = await openMeldingen();
		const toggle = await schakelaar(sheet);

		await userEvent.click(toggle);

		await screen.findByText(/Je pc is niet bereikbaar/);
		await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
		expect(phone.subscription).toBeNull();
	});

	it("een pc die de telefoon kwijt is, krijgt hem bij de proefmelding vanzelf opnieuw en het lukt dan", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		let tests = 0;
		const calls = fakePc({
			...baseRoutes,
			...pushRoutes,
			"POST /api/v1/webpush/test": () => (++tests === 1 ? errorReply(404, "WEBPUSH_NOT_SUBSCRIBED", "This phone is not subscribed") : { outcome: "delivered" }),
		});
		renderApp();
		const sheet = await openMeldingen();
		await schakelaar(sheet);

		await userEvent.click(within(sheet).getByRole("button", { name: "Stuur een proefmelding" }));

		await screen.findByText(/De proefmelding is verstuurd/);
		expect(screen.queryByText(/not subscribed/)).toBeNull();
		const order = calls.filter((call) => call.path.startsWith("/api/v1/webpush/") && call.method === "POST").map((call) => call.path);
		expect(order.slice(-3)).toEqual(["/api/v1/webpush/test", "/api/v1/webpush/subscription", "/api/v1/webpush/test"]);
	});

	it("zegt in gewoon Nederlands wat er mis is als de pc de telefoon ook na opnieuw aanmelden niet kent", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes, "POST /api/v1/webpush/test": () => errorReply(404, "WEBPUSH_NOT_SUBSCRIBED", "This phone is not subscribed") });
		renderApp();
		const sheet = await openMeldingen();
		await schakelaar(sheet);

		await userEvent.click(within(sheet).getByRole("button", { name: "Stuur een proefmelding" }));

		await screen.findByText(/Je pc kent deze telefoon niet meer\. Zet meldingen uit en weer aan\./);
		expect(screen.queryByText(/This phone is not subscribed/)).toBeNull();
	});
});

describe("de uitnodiging op Voor jou", () => {
	async function voorJou() {
		await screen.findByRole("navigation", { name: "Hoofdmenu" });
		return screen.findByRole("heading", { name: "Welke provider?" });
	}

	it("vraagt één keer rustig of het mag, en Zet aan vraagt direct om toestemming", async () => {
		phone = installPhone();
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		await voorJou();

		const invite = await screen.findByRole("region", { name: "Meldingen aanzetten" });
		expect(within(invite).getByText("Zal ik het melden als er iets op je wacht?")).toBeInTheDocument();
		expect(phone.asked).toBe(0);

		await userEvent.click(within(invite).getByRole("button", { name: "Zet aan" }));

		await waitFor(() => expect(phone.asked).toBe(1));
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/webpush/subscription")).toBe(true));
		expect(screen.queryByRole("region", { name: "Meldingen aanzetten" })).toBeNull();
		expect(phone.permission).toBe("granted");
	});

	it("Niet nu verbergt hem voorgoed en vraagt niets", async () => {
		phone = installPhone();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		const first = renderApp();
		await voorJou();
		await userEvent.click(within(await screen.findByRole("region", { name: "Meldingen aanzetten" })).getByRole("button", { name: "Niet nu" }));
		expect(screen.queryByRole("region", { name: "Meldingen aanzetten" })).toBeNull();
		expect(phone.asked).toBe(0);

		// Een volgende keer dat de app opent: niet opnieuw.
		first.unmount();
		renderApp();
		await voorJou();
		await act(async () => undefined);
		expect(screen.queryByRole("region", { name: "Meldingen aanzetten" })).toBeNull();
	});

	it("komt ook na Zet aan niet terug", async () => {
		phone = installPhone({ answer: "denied" });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		const first = renderApp();
		await voorJou();
		await userEvent.click(within(await screen.findByRole("region", { name: "Meldingen aanzetten" })).getByRole("button", { name: "Zet aan" }));
		await waitFor(() => expect(phone.asked).toBe(1));
		first.unmount();
		renderApp();
		await voorJou();
		await act(async () => undefined);
		expect(screen.queryByRole("region", { name: "Meldingen aanzetten" })).toBeNull();
	});

	it.each([
		["geblokkeerd in de instellingen", () => installPhone({ permission: "denied" })],
		["niet op het beginscherm", () => installPhone({ installed: false })],
		[
			"een browser zonder meldingen",
			() => {
				const made = installPhone({ ios: false });
				Reflect.deleteProperty(window, "PushManager");
				return made;
			},
		],
		["al aan", () => installPhone({ permission: "granted", subscribed: true })],
	])("laat hem niet zien bij %s", async (_name, install) => {
		phone = install();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		await voorJou();
		await act(async () => undefined);
		await waitFor(() => expect(window.localStorage.getItem("ayo-notify-invite")).toBeNull());
		expect(screen.queryByRole("region", { name: "Meldingen aanzetten" })).toBeNull();
	});
});

describe("uitloggen", () => {
	it("haalt de telefoon van de lijst van je pc", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		const calls = fakePc({ ...baseRoutes, ...pushRoutes });
		renderApp();
		const sheet = await openVerbinding();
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
	const twoCards = {
		"GET /api/v1/stand": {
			items: [
				standItem({ projectId: "kas", projectName: "Kassa", id: "a", title: "Eerste?" }),
				standItem({ projectId: "kas", projectName: "Kassa", id: "b", title: "Tweede?" }),
			],
			auto: [],
		},
	};

	it("is het aantal dat ook op het tabblad staat", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes, ...twoCards });
		renderApp();

		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		expect(await within(bar).findByLabelText("2 wachten op jou")).toBeInTheDocument();
		await waitFor(() => expect(phone.badge.at(-1)).toBe(2));
	});

	it("staat er meteen als je meldingen aanzet, niet pas als het aantal verandert", async () => {
		phone = installPhone();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes, ...twoCards });
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await within(bar).findByLabelText("2 wachten op jou");
		// Zonder toestemming is er niets op het icoon gezet.
		expect(phone.badge).toEqual([]);
		const sheet = await openMeldingen();

		await userEvent.click(await schakelaar(sheet));

		await waitFor(() => expect(phone.badge.at(-1)).toBe(2));
	});

	it("staat er ook meteen na Zet aan op Voor jou", async () => {
		phone = installPhone();
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes, ...twoCards });
		renderApp();
		const invite = await screen.findByRole("region", { name: "Meldingen aanzetten" });

		await userEvent.click(within(invite).getByRole("button", { name: "Zet aan" }));

		await waitFor(() => expect(phone.badge.at(-1)).toBe(2));
	});

	it("gaat weg als je meldingen uitzet", async () => {
		phone = installPhone({ permission: "granted", subscribed: true });
		signedIn();
		fakePc({ ...baseRoutes, ...pushRoutes, ...twoCards });
		renderApp();
		const sheet = await openMeldingen();
		await waitFor(() => expect(phone.badge.at(-1)).toBe(2));

		await userEvent.click(await schakelaar(sheet));

		await waitFor(() => expect(phone.badge.at(-1)).toBe("clear"));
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
