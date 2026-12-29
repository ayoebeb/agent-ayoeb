import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { fakePc, renderApp } from "./test-pc";

cleanPhone();

const AP = "/api/v1/sessions/kas-orch/autopilot";
const run = (over: Record<string, unknown> = {}) => ({ id: "r1", sessionId: "kas-orch", projectId: "kas", state: "running", task: "Maak de import sneller", criteria: "Tests groen", lastGap: "Nog geen meting", iteration: 1, maxIterations: 8, permissionsAllowed: 2, permissionsDenied: 0, endedAt: "", ...over });
const view = (over: Record<string, unknown> = {}) => ({ run: run(), events: [], parked: [], warnings: [], ...over });

async function openAutopilot(routes: Record<string, unknown>) {
	signedIn();
	const calls = fakePc({ ...baseRoutes, ...routes });
	renderApp();
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }));
	const chat = await screen.findByRole("dialog", { name: "Kassa" });
	return { chat, calls };
}

describe("Autopilot", () => {
	it("start met één taak, en houdt de tekst als starten mislukt", async () => {
		const { chat, calls } = await openAutopilot({ [`GET ${AP}`]: { events: [], parked: [], warnings: [] }, [`POST ${AP}`]: () => new Response(JSON.stringify({ code: "BOOM", message: "x" }), { status: 500 }) });
		await userEvent.click(await within(chat).findByRole("button", { name: "Autopilot" }));
		const sheet = await screen.findByRole("dialog", { name: "Autopilot" });
		await userEvent.type(within(sheet).getByLabelText("Taak"), "Maak de import sneller");
		await userEvent.click(within(sheet).getByRole("button", { name: "Start Autopilot" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === AP)).toBe(true));
		expect(calls.find((call) => call.method === "POST" && call.path === AP)?.body).toEqual({ task: "Maak de import sneller" });
		expect(await within(sheet).findByRole("alert")).toBeInTheDocument();
		expect(within(sheet).getByLabelText("Taak")).toHaveValue("Maak de import sneller");
	});

	it("toont een lopende ronde als regel boven de chat, en de stand, taak en 'Klaar als' in het blad", async () => {
		const { chat } = await openAutopilot({ [`GET ${AP}`]: view() });
		await userEvent.click(await within(chat).findByRole("button", { name: /Autopilot aan · ronde 2 van 8/ }));
		const sheet = await screen.findByRole("dialog", { name: "Autopilot" });
		expect(within(sheet).getByTestId("autopilot-state")).toHaveTextContent("Bezig: ronde 2 van 8");
		expect(within(sheet).getByText("Maak de import sneller")).toBeInTheDocument();
		expect(within(sheet).getByText("Tests groen")).toBeInTheDocument();
		expect(within(sheet).getByText("Nog geen meting")).toBeInTheDocument();
	});

	it("vraagt één keer of je zeker weet dat je wilt stoppen, en stopt dan", async () => {
		const { chat, calls } = await openAutopilot({ [`GET ${AP}`]: view(), [`POST ${AP}/stop`]: {} });
		await userEvent.click(await within(chat).findByRole("button", { name: /Autopilot aan/ }));
		const sheet = await screen.findByRole("dialog", { name: "Autopilot" });
		await userEvent.click(within(sheet).getByRole("button", { name: "Stop Autopilot" }));
		await userEvent.click(within(sheet).getByRole("button", { name: "Nee, terug" }));
		expect(calls.some((call) => call.path.endsWith("/stop"))).toBe(false);
		await userEvent.click(within(sheet).getByRole("button", { name: "Stop Autopilot" }));
		await userEvent.click(within(sheet).getByRole("button", { name: "Ja, stop" }));
		await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/stop"))).toHaveLength(1));
	});

	it("laat je afhandelen wat wacht, doorgaan, en een eigen besluit ongedaan maken", async () => {
		const parkedView = view({
			run: run({ state: "parked" }),
			parked: [{ id: "e1", summary: "Betaling met echt geld testen?", detail: "Hij mag geen geld uitgeven", resolvedAt: null }],
			report: { parked: [{ id: "e1", summary: "Betaling met echt geld testen?", detail: "Hij mag geen geld uitgeven", resolvedAt: null }], decisions: [{ id: "d1", summary: "Koos de testomgeving", basedOn: ["a"], resolvedAt: null }], mergedPrs: [], gaps: [] },
		});
		const { chat, calls } = await openAutopilot({ [`GET ${AP}`]: parkedView, "POST /api/v1/autopilot/items/e1/resolve": {}, "POST /api/v1/autopilot/items/d1/undo": {}, [`POST ${AP}/resume`]: {} });
		await userEvent.click(await within(chat).findByRole("button", { name: "Autopilot wacht op jou" }));
		const sheet = await screen.findByRole("dialog", { name: "Autopilot" });
		expect(within(sheet).getByText("Betaling met echt geld testen?")).toBeInTheDocument();
		await userEvent.click(within(sheet).getByRole("button", { name: "Afgehandeld" }));
		await userEvent.click(within(sheet).getByRole("button", { name: "Ongedaan maken" }));
		await userEvent.click(within(sheet).getByRole("button", { name: "Ga door" }));
		await waitFor(() => expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(expect.arrayContaining(["/api/v1/autopilot/items/e1/resolve", "/api/v1/autopilot/items/d1/undo", `${AP}/resume`])));
	});

	it("behandelt een pc zonder Autopilot als 'geen ronde'", async () => {
		const { chat } = await openAutopilot({});
		await userEvent.click(await within(chat).findByRole("button", { name: "Autopilot" }));
		expect(await screen.findByRole("dialog", { name: "Autopilot" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Start Autopilot" })).toBeDisabled();
	});
});
