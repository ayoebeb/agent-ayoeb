import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { baseRoutes, cleanPhone, PASSWORD, signedIn } from "./test-app";
import { fakePc, fileReply, message, renderApp, snapshot } from "./test-pc";

// Gedrag van de oude telefoon-app dat de nieuwe app ook moet hebben: veilige berichten,
// links naar bestanden, grote bestanden, en werken zonder moderne browserfuncties.

cleanPhone();

const CHAT = "GET /api/v1/sessions/kas-orch/conversation";
const SEND = "POST /api/v1/sessions/kas-orch/conversation/messages";
const FILE = "GET /api/v1/sessions/kas-orch/workspace/file";

async function openChat() {
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
	await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }, { timeout: 6000 }));
	return screen.findByRole("dialog", { name: "Kassa" }, { timeout: 6000 });
}

describe("een bericht in een chat is veilig", () => {
	it("maakt nooit een element van HTML, en nooit een link van een ander schema", async () => {
		signedIn();
		const text = [
			"<script>window.hacked = 1</script><img src=x onerror=\"window.hacked = 2\">",
			"[klik](javascript:alert(1)) en [web](https://example.com/pagina)",
		].join("\n\n");
		fakePc({ ...baseRoutes, [CHAT]: snapshot([message(1, "assistant", text)]) });
		renderApp();
		const chat = await openChat();
		await within(chat).findByText("web", {}, { timeout: 6000 });
		expect(chat.querySelector("script")).toBeNull();
		expect(chat.querySelector("img[src='x']")).toBeNull();
		expect(chat.querySelector("a[href^='javascript']")).toBeNull();
		const web = within(chat).getByRole("link", { name: "web" });
		expect(web).toHaveAttribute("target", "_blank");
		expect(web.getAttribute("rel")).toContain("noopener");
	});

	it("laat een tabel zijwaarts schuiven in plaats van de chat te verbreden", async () => {
		signedIn();
		fakePc({ ...baseRoutes, [CHAT]: snapshot([message(1, "assistant", "| a | b |\n| - | - |\n| 1 | 2 |")]) });
		renderApp();
		const chat = await openChat();
		const table = await within(chat).findByRole("table");
		expect(table.parentElement).not.toBe(chat);
		expect(table.parentElement?.tagName).not.toBe("ARTICLE");
	});
});

describe("links naar bestanden in een chat", () => {
	it("opent een bestand op de regel die de link noemt", async () => {
		signedIn();
		fakePc({ ...baseRoutes, [CHAT]: snapshot([message(1, "assistant", "Kijk bij [de code](src/a.ts:2).")]),
			[FILE]: { content: "een\ntwee\ndrie", binary: false, size: 12 },
			"GET /api/v1/sessions/kas-orch/workspace/files": { files: [] } });
		renderApp();
		const chat = await openChat();
		await userEvent.click(await within(chat).findByRole("button", { name: "de code" }));
		const page = await screen.findByRole("dialog", { name: "a.ts" }, { timeout: 6000 });
		await within(page).findByText("twee");
		expect(page.querySelector("[data-marked='true']")?.textContent).toContain("twee");
	});

	it("haalt een bijlage van de agent op met het wachtwoord in een header en nooit in het adres", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [CHAT]: snapshot([message(1, "assistant", "Zie [het advies](ao://sessions/kas/kas-orch/artifacts/out/advies.md).")]),
			"GET /api/v1/sessions/kas-orch/artifact-files/out/advies.md": () => fileReply("# Advies\n\nKies Mollie", "text/markdown") });
		renderApp();
		const chat = await openChat();
		await userEvent.click(await within(chat).findByRole("button", { name: "het advies" }));
		const page = await screen.findByRole("dialog", { name: "advies.md" }, { timeout: 6000 });
		expect(await within(page).findByRole("heading", { name: "Advies" })).toBeInTheDocument();
		const call = calls.find((entry) => entry.path.endsWith("/artifact-files/out/advies.md"))!;
		expect(call.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
		expect(call.url).not.toContain(PASSWORD);
	});
});

describe("bestanden versturen", () => {
	it("stuurt alleen tekst zonder iets op de pc klaar te zetten", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [SEND]: {} });
		renderApp();
		const chat = await openChat();
		await userEvent.type(await within(chat).findByLabelText("Bericht"), "Hallo");
		await userEvent.click(within(chat).getByRole("button", { name: "Verstuur" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/conversation/messages"))).toBe(true));
		expect(calls.some((call) => call.path.endsWith("/attachments"))).toBe(false);
	});

	it("weigert een te groot bestand in gewone woorden en laat de rest staan", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, [SEND]: {} });
		renderApp();
		const chat = await openChat();
		const box = await within(chat).findByLabelText("Bericht");
		await userEvent.type(box, "Mijn tekst");
		const big = new File(["x"], "film.mov", { type: "video/quicktime" });
		Object.defineProperty(big, "size", { value: 40 * 1024 * 1024 });
		await userEvent.upload(chat.querySelector<HTMLInputElement>("input[type=file]")!, big);
		expect(await screen.findByText(/te groot/)).toBeInTheDocument();
		expect(box).toHaveValue("Mijn tekst");
		expect(calls.some((call) => call.path.endsWith("/attachments"))).toBe(false);
	});
});

describe("werkt zonder moderne browserfuncties", () => {
	it("verstuurt een bericht ook als crypto.randomUUID ontbreekt", async () => {
		signedIn();
		vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) });
		const calls = fakePc({ ...baseRoutes, [SEND]: {} });
		renderApp();
		const chat = await openChat();
		await userEvent.type(await within(chat).findByLabelText("Bericht"), "Hoi");
		await userEvent.click(within(chat).getByRole("button", { name: "Verstuur" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/conversation/messages"))).toBe(true));
	});

	it("kopieert een opdracht ook zonder klembord-API", async () => {
		signedIn();
		const exec = vi.fn(() => true);
		Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
		vi.stubGlobal("navigator", { ...navigator, clipboard: undefined, onLine: true, userAgent: navigator.userAgent });
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [{ ...(await import("./test-pc")).standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "c1", title: "Draai dit", options: [], category: "test", command: "npm test" }) }], auto: [] } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /Kopieer opdracht/ }));
		expect(await screen.findByText("Gekopieerd")).toBeInTheDocument();
		expect(exec).toHaveBeenCalledWith("copy");
	});
});
