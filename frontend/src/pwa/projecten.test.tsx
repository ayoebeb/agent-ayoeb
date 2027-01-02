import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { fakePc, fileReply, renderApp, session } from "./test-pc";

cleanPhone();

const account = (id: string, email: string, used: number, over: Record<string, unknown> = {}) => ({
	id, provider: "claude", default: false, device: true, loggedIn: true, signedIn: true, email,
	limits: { windows: [{ id: "5h", label: "5 uur", usedPercent: used, resetsAt: "2026-12-22T18:00:00Z", durationMinutes: 300 }] },
	...over,
});

async function toProjecten() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
}

describe("Projecten", () => {
	it("toont per project wat op je wacht en wat loopt", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		await toProjecten();
		const kassa = await screen.findByRole("button", { name: /Kassa/ });
		expect(kassa).toHaveTextContent("1 voor jou");
		expect(kassa).toHaveTextContent("1 agent werkt");
		expect(screen.getByRole("button", { name: /Reisplanner/ })).toHaveTextContent("Rustig");
	});

	it("opent een project met wat wacht, wat loopt en de bestanden en pagina's van de agents", async () => {
		signedIn();
		const files = [{ name: "advies.pdf", path: "out/advies.pdf", kind: "pdf", size: 10, updatedAt: "2026-12-22T09:00:00Z" }];
		fakePc({
			...baseRoutes,
			"GET /api/v1/orchestrators": { sessions: [session({ id: "kas-orch", kind: "orchestrator", projectId: "kas", displayName: "Kassa", artifactFiles: files })] },
			"GET /api/v1/sessions/kas-orch/artifact-files/out/advies.pdf": () => fileReply("%PDF-1.4", "application/pdf"),
		});
		renderApp();
		await toProjecten();
		await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }));
		const page = await screen.findByRole("dialog", { name: "Kassa" });
		expect(within(page).getByRole("button", { name: "Open de chat" })).toBeInTheDocument();
		expect(within(page).getByText("Welke provider?")).toBeInTheDocument();
		expect(within(page).getByText("Betaling koppelen")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: /advies\.pdf/ }));
		expect(await screen.findByRole("dialog", { name: "advies.pdf" })).toBeInTheDocument();
	});

	it("toont de waar-was-ik-regel als lijstrij, opent de kaart waar hij naar wijst en sluit hem", async () => {
		signedIn();
		const visit = { line: "Je was 5 dagen weg. Laatste werk: Betaling koppelen. Nu: beantwoord “Welke provider?”.", target: { kind: "card", projectId: "kas", id: "q1" } };
		const calls = fakePc({
			...baseRoutes,
			"POST /api/v1/assistant/projects/kas/visit": visit,
			"POST /api/v1/assistant/projects/kas/visit/close": {},
		});
		renderApp();
		await toProjecten();
		await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }));
		const page = await screen.findByRole("dialog", { name: "Kassa" });
		const row = await within(page).findByRole("button", { name: /Je was 5 dagen weg/ });
		expect(calls.find((call) => call.path.endsWith("/kas/visit"))?.body).toEqual({ opened: true });
		await userEvent.click(row);
		expect(await screen.findByRole("heading", { name: "Welke provider?" })).toBeInTheDocument();
		expect(calls.some((call) => call.path.endsWith("/kas/visit/close"))).toBe(true);
	});

	it("start een nieuwe taak met foto's en zegt waar hij begon", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/orchestrators/delegate": { workerId: "w9" } });
		renderApp();
		await toProjecten();
		await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }));
		const page = await screen.findByRole("dialog", { name: "Kassa" });
		await userEvent.click(within(page).getByRole("button", { name: "Nieuwe taak" }));
		const sheet = await screen.findByRole("dialog", { name: "Nieuwe taak" });
		await userEvent.type(within(sheet).getByLabelText("Taak"), "Maak de zoekbalk sneller");
		await userEvent.upload(within(sheet).getByLabelText("Foto toevoegen"), [new File(["a"], "een.png", { type: "image/png" }), new File(["b"], "twee.png", { type: "image/png" })]);
		await waitFor(() => expect(within(sheet).getAllByRole("button", { name: /verwijderen/ })).toHaveLength(2));
		await userEvent.click(within(sheet).getByRole("button", { name: "Start taak" }));

		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/delegate"))).toBe(true));
		const body = calls.find((call) => call.path.endsWith("/delegate"))!.body as { projectId: string; brief: string; attachments: unknown[] };
		expect(body).toMatchObject({ projectId: "kas", brief: "Maak de zoekbalk sneller" });
		expect(body.attachments).toHaveLength(2);
		expect(await screen.findByText("Taak gestart bij Kassa")).toBeInTheDocument();
	});

	it("houdt de tekst van een nieuwe taak als je het blad sluit zonder te starten", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		await toProjecten();
		await userEvent.click(await screen.findByRole("button", { name: "Nieuwe taak" }));
		let sheet = await screen.findByRole("dialog", { name: "Nieuwe taak" });
		await userEvent.type(within(sheet).getByLabelText("Taak"), "Nog niet af");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nieuwe taak" })).toBeNull());
		await userEvent.click(screen.getByRole("button", { name: "Nieuwe taak" }));
		sheet = await screen.findByRole("dialog", { name: "Nieuwe taak" });
		expect(within(sheet).getByLabelText("Taak")).toHaveValue("Nog niet af");
	});
});

describe("Gebruik per account", () => {
	it("toont per account hoeveel er is gebruikt en wisselt van account", async () => {
		signedIn();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/agents/accounts": { accounts: [account("a1", "jij@example.com", 62, { default: true }), account("a2", "werk@example.com", 8)] },
			"POST /api/v1/agents/accounts/a2/default": {},
		});
		renderApp();
		await toProjecten();
		await userEvent.click(await screen.findByRole("button", { name: /Claude/ }));
		const page = await screen.findByRole("dialog", { name: "Gebruik" });
		expect(within(page).getByText("jij@example.com")).toBeInTheDocument();
		expect(within(page).getByText("62%")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "In gebruik" })).toBeDisabled();
		await userEvent.click(within(page).getByRole("button", { name: "Gebruik dit account" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/v1/agents/accounts/a2/default")).toBe(true));
		expect(await screen.findByText(/wordt nu gebruikt/)).toBeInTheDocument();
	});
});

describe("een limiet bereikt", () => {
	const auto = { kind: "usage_prompt", key: "p1", sessionId: "", projectId: "kas", projectName: "Kassa", title: "Limiet", detail: "5 uur", status: "paused", review: "", who: "", group: "you", since: "2026-12-22T09:00:00Z", resumesAt: "2026-12-22T18:00:00Z" };
	const prompt = { id: "p1", resetsAt: "2026-12-22T18:00:00Z", sessions: ["s1", "s2"], options: [{ accountId: "a2", email: "werk@example.com", fiveHourUsedPercent: 8, weeklyUsedPercent: 20, full: false }] };

	it("laat je wisselen van account of wachten", async () => {
		signedIn();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [auto] },
			"GET /api/v1/agents/accounts/limit-prompts": { prompts: [prompt] },
			"POST /api/v1/agents/accounts/limit-prompts/p1/switch": {},
			"POST /api/v1/agents/accounts/limit-prompts/p1/wait": {},
		});
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Wissel van account of wacht" }));
		const sheet = await screen.findByRole("dialog");
		expect(await within(sheet).findByText("2 agents zijn gestopt")).toBeInTheDocument();
		await userEvent.click(within(sheet).getByRole("button", { name: "Wissel naar werk@example.com" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/p1/switch"))).toBe(true));
		expect(calls.find((call) => call.path.endsWith("/p1/switch"))?.body).toEqual({ accountId: "a2" });
	});

	it("laat je wachten tot de limiet weer vol is", async () => {
		signedIn();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [auto] },
			"GET /api/v1/agents/accounts/limit-prompts": { prompts: [prompt] },
			"POST /api/v1/agents/accounts/limit-prompts/p1/wait": {},
		});
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: "Wissel van account of wacht" }));
		const sheet = await screen.findByRole("dialog");
		await userEvent.click(await within(sheet).findByRole("button", { name: "Wacht tot de limiet weer vol is" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/p1/wait"))).toBe(true));
	});
});

