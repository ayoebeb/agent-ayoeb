import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, renderApp } from "./test-pc";

cleanPhone();

const state = (enabled: boolean) => ({
	enabled, running: enabled, sessionId: enabled ? "assist-1" : undefined, memoryFolder: "", model: "claude-sonnet-5-5", effort: "", dailyRunCap: 12,
	use: { day: "2027-01-05", automatic: 0, owner: 0, cap: 12, nearLimit: false }, notes: [],
});

async function toAssistent() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Assistent/ }));
}

describe("Iets doorgeven aan je assistent", () => {
	it("laat het vak niet zien zolang je assistent uit staat", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(false) });
		renderApp();
		await toAssistent();
		expect(await screen.findByText("Je assistent staat uit")).toBeInTheDocument();
		expect(screen.queryByLabelText("Iets doorgeven")).not.toBeInTheDocument();
	});

	it("geeft je regel door als telefoon, leegt het vak en zegt dat het is doorgegeven", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(true), "POST /api/v1/assistant/capture": { repeated: false } });
		renderApp();
		await toAssistent();
		const box = await screen.findByLabelText("Iets doorgeven");
		await userEvent.type(box, "Bel de loodgieter");
		await userEvent.click(screen.getByRole("button", { name: "Geef door" }));
		expect(await screen.findByText("Doorgegeven aan je assistent")).toBeInTheDocument();
		const sent = calls.find((c) => c.method === "POST" && c.path === "/api/v1/assistant/capture");
		expect(sent?.body).toMatchObject({ source: "phone", text: "Bel de loodgieter" });
		expect(String(sent?.body?.id)).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
		await waitFor(() => expect(box).toHaveValue(""));
	});

	it("geeft niets door als het vak leeg is", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(true), "POST /api/v1/assistant/capture": { repeated: false } });
		renderApp();
		await toAssistent();
		await userEvent.click(await screen.findByRole("button", { name: "Geef door" }));
		expect(calls.some((c) => c.path === "/api/v1/assistant/capture")).toBe(false);
	});

	it("houdt je tekst als het doorgeven mislukt en stuurt bij een nieuwe poging hetzelfde nummer mee", async () => {
		signedIn();
		let fail = true;
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": state(true),
			"POST /api/v1/assistant/capture": () => (fail ? errorReply(409, "ASSISTANT_OFF", "The assistant is off") : { repeated: false }),
		});
		renderApp();
		await toAssistent();
		const box = await screen.findByLabelText("Iets doorgeven");
		await userEvent.type(box, "Factuur bewaren");
		await userEvent.click(screen.getByRole("button", { name: "Geef door" }));
		expect(await screen.findByText(/Doorgeven is niet gelukt. Je tekst blijft hier staan/)).toBeInTheDocument();
		expect(box).toHaveValue("Factuur bewaren");
		fail = false;
		await userEvent.click(screen.getByRole("button", { name: "Geef door" }));
		expect(await screen.findByText("Doorgegeven aan je assistent")).toBeInTheDocument();
		const ids = calls.filter((c) => c.path === "/api/v1/assistant/capture").map((c) => c.body?.id);
		expect(ids).toHaveLength(2);
		expect(ids[0]).toBe(ids[1]);
	});

	it("geeft een aangepaste tekst een nieuw nummer, zodat hij niet voor een herhaling wordt aangezien", async () => {
		signedIn();
		let fail = true;
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/assistant": state(true),
			"POST /api/v1/assistant/capture": () => (fail ? errorReply(409, "ASSISTANT_OFF", "The assistant is off") : { repeated: false }),
		});
		renderApp();
		await toAssistent();
		const box = await screen.findByLabelText("Iets doorgeven");
		await userEvent.type(box, "Factuur bewaren");
		await userEvent.click(screen.getByRole("button", { name: "Geef door" }));
		expect(await screen.findByText(/Doorgeven is niet gelukt. Je tekst blijft hier staan/)).toBeInTheDocument();
		await userEvent.type(box, " en betalen");
		fail = false;
		await userEvent.click(screen.getByRole("button", { name: "Geef door" }));
		expect(await screen.findByText("Doorgegeven aan je assistent")).toBeInTheDocument();
		const sent = calls.filter((c) => c.path === "/api/v1/assistant/capture");
		expect(sent).toHaveLength(2);
		expect(sent[1].body?.text).toBe("Factuur bewaren en betalen");
		expect(sent[1].body?.id).not.toBe(sent[0].body?.id);
	});

	it("geeft een foto door zonder tekst, met het uploadteken erbij", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "GET /api/v1/assistant": state(true), "POST /api/v1/assistant/capture": { repeated: false } });
		renderApp();
		await toAssistent();
		await screen.findByLabelText("Iets doorgeven");
		await userEvent.upload(screen.getByLabelText("Foto nemen of kiezen"), new File([new Uint8Array([1, 2, 3])], "bon.jpg", { type: "image/jpeg" }));
		await screen.findByAltText("Foto 1");
		await userEvent.click(screen.getByRole("button", { name: "Geef door" }));
		expect(await screen.findByText("Doorgegeven aan je assistent")).toBeInTheDocument();
		const sent = calls.find((c) => c.path === "/api/v1/assistant/capture");
		expect(sent?.headers.get("X-AO-Attachment-Upload")).toBe("1");
		expect(sent?.body).toMatchObject({ source: "phone", attachments: [{ mimeType: "image/jpeg" }] });
		expect(sent?.body).not.toHaveProperty("text");
	});
});
