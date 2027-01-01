import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { fakePc, renderApp } from "./test-pc";

cleanPhone();

const state = (over: Record<string, unknown> = {}) => ({
	enabled: false, running: false, memoryFolder: "", model: "claude-sonnet-5-5", effort: "", dailyRunCap: 12,
	use: { day: "2027-01-05", automatic: 0, owner: 0, cap: 12, nearLimit: false }, notes: [], ...over,
});

async function toAssistent() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Assistent/ }));
}

describe("Assistent", () => {
	it("heeft een eigen tabblad, staat standaard uit en zet aan op jouw tik", async () => {
		signedIn();
		let current = state();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": () => current,
			"PUT /api/v1/assistant": (call: { body?: Record<string, unknown> }) => {
				current = state({ enabled: call.body?.enabled, running: true, sessionId: "assist-1" });
				return current;
			},
		});
		renderApp();
		await toAssistent();
		expect(await screen.findByText("Je assistent staat uit")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open de chat" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Zet aan" }));
		expect(await screen.findByText("Je assistent staat aan")).toBeInTheDocument();
		expect(calls.find((c) => c.method === "PUT" && c.path === "/api/v1/assistant")?.body).toEqual({ enabled: true });
		expect(screen.getByRole("button", { name: "Open de chat" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Zet uit" })).toBeInTheDocument();
	});

	it("laat het gebruik van vandaag zien en zegt het als het limiet bijna bereikt is", async () => {
		signedIn();
		fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": state({ enabled: true, running: true, sessionId: "a", use: { day: "d", automatic: 2, owner: 1, cap: 12, nearLimit: true } }),
		});
		renderApp();
		await toAssistent();
		expect(await screen.findByText("Vandaag: 2 van 12 keer uit zichzelf, 1 keer op jouw vraag.")).toBeInTheDocument();
		expect(screen.getByText(/Alleen wat dringend is gaat door/)).toBeInTheDocument();
	});

	it("laat zien wat hij onthoudt en laat je elke regel vergeten", async () => {
		signedIn();
		let notes = [{ id: "n1", text: "Vrijdag vrij", createdAt: "2027-01-01T10:00:00Z" }, { id: "n2", text: "Korte berichten", createdAt: "2027-01-01T11:00:00Z" }];
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": () => state({ enabled: true, notes }),
			"DELETE /api/v1/assistant/notes/n1": () => {
				notes = notes.filter((n) => n.id !== "n1");
				return state({ enabled: true, notes });
			},
			"DELETE /api/v1/assistant/notes": () => {
				notes = [];
				return state({ enabled: true, notes });
			},
		});
		renderApp();
		await toAssistent();
		expect(await screen.findByText("Vrijdag vrij")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Vergeet: Vrijdag vrij" }));
		await waitFor(() => expect(screen.queryByText("Vrijdag vrij")).not.toBeInTheDocument());
		expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/v1/assistant/notes/n1")).toBe(true);
		expect(screen.getByText("Korte berichten")).toBeInTheDocument();
	});

	it("vraagt eerst om een tweede tik voor alles vergeten", async () => {
		signedIn();
		let notes = [{ id: "n1", text: "a", createdAt: "2027-01-01T10:00:00Z" }, { id: "n2", text: "b", createdAt: "2027-01-01T11:00:00Z" }];
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": () => state({ enabled: true, notes }),
			"DELETE /api/v1/assistant/notes": () => {
				notes = [];
				return state({ enabled: true, notes });
			},
		});
		renderApp();
		await toAssistent();
		await userEvent.click(await screen.findByRole("button", { name: "Vergeet alles" }));
		expect(calls.some((c) => c.method === "DELETE")).toBe(false);
		await userEvent.click(screen.getByRole("button", { name: "Ja, vergeet alles" }));
		expect(await screen.findByText("Nog niets onthouden.")).toBeInTheDocument();
	});
});
