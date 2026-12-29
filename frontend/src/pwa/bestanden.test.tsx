import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { baseRoutes, cleanPhone, signedIn } from "./test-app";
import { errorReply, fakePc, fileReply, message, renderApp, session, snapshot } from "./test-pc";

vi.mock("./components/PdfPages", () => ({ default: () => <div data-testid="pdf-pages">pdf pagina's</div> }));

cleanPhone();

const FILE = "GET /api/v1/sessions/kas-orch/workspace/file";
const BLOB = "GET /api/v1/sessions/kas-orch/workspace/file/blob";
const LIST = "GET /api/v1/sessions/kas-orch/workspace/files";
const ART = (path: string) => `GET /api/v1/sessions/kas-orch/artifact-files/${path}`;

const SLOW = { timeout: 6000 };

/** Opent de chat waarin de agent een bijlage noemt, en tikt erop. */
async function openAttachment(routes: Record<string, unknown>, path: string, name = path.split("/").pop()!) {
	signedIn();
	fakePc({ ...baseRoutes, "GET /api/v1/sessions/kas-orch/conversation": snapshot([message(1, "assistant", `Klaar.\n\nBijlagen:\n- ${path}`)]), [LIST]: { files: [] }, ...routes });
	renderApp();
	const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" }, SLOW);
	await userEvent.click(within(bar).getByRole("button", { name: /Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }, SLOW));
	const chat = await screen.findByRole("dialog", { name: "Kassa" }, SLOW);
	const row = await within(chat).findByRole("button", { name: new RegExp(name.replace(".", "\\.")) }, SLOW);
	await userEvent.click(row);
	return screen.findByRole("dialog", { name }, SLOW);
}

describe("een bestand openen", () => {
	it("toont Markdown opgemaakt, en op verzoek als bron en terug", async () => {
		const page = await openAttachment({ [FILE]: { content: "# Titel\n\nEen **dikke** regel", binary: false, size: 20 } }, "uploads/n.md");
		expect(await within(page).findByRole("heading", { name: "Titel" })).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Toon de bron" }));
		expect(within(page).getByText(/# Titel/)).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Toon opgemaakt" }));
		expect(await within(page).findByRole("heading", { name: "Titel" })).toBeInTheDocument();
	});

	it("toont code met regelnummers", async () => {
		const page = await openAttachment({ [FILE]: { content: "een\ntwee\ndrie", binary: false, size: 12 } }, "src/a.ts");
		await within(page).findByText("twee");
		expect(page.querySelectorAll("[data-n]")).toHaveLength(3);
	});

	it("toont html als tekst, en een pagina alleen zonder scripts en zonder de herkomst van de app", async () => {
		const page = await openAttachment({ [FILE]: { content: "<h1>Hoi</h1><script>alert(1)</script>", binary: false, size: 30 } }, "out/p.html");
		await within(page).findByText(/<h1>Hoi<\/h1>/);
		await userEvent.click(within(page).getByRole("button", { name: "Toon de pagina" }));
		const frame = page.querySelector("iframe")!;
		expect(frame.getAttribute("sandbox")).toBe("");
		expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
		await userEvent.click(within(page).getByRole("button", { name: "Toon de tekst" }));
		expect(page.querySelector("iframe")).toBeNull();
	});

	it("toont een foto die je kunt inzoomen, via een afbeelding en nooit als pagina", async () => {
		URL.createObjectURL = vi.fn(() => "blob:test");
		URL.revokeObjectURL = vi.fn();
		const page = await openAttachment({ [BLOB]: () => fileReply("png", "image/png") }, "uploads/s.png", "s.png");
		const image = await within(page).findByRole("img", { name: "s.png" });
		expect(image.tagName).toBe("IMG");
		expect(page.querySelector("iframe, object, embed")).toBeNull();
	});

	it("opent een pdf uit de bestanden van een project met alle pagina's", async () => {
		signedIn();
		const files = [{ name: "advies.pdf", path: "out/advies.pdf", kind: "pdf", size: 10, updatedAt: "2026-12-22T09:00:00Z" }];
		fakePc({
			...baseRoutes,
			"GET /api/v1/orchestrators": { sessions: [session({ id: "kas-orch", kind: "orchestrator", projectId: "kas", displayName: "Kassa", artifactFiles: files })] },
			[ART("out/advies.pdf")]: () => fileReply("%PDF-1.4", "application/pdf"),
		});
		renderApp();
		const bar = await screen.findByRole("navigation", { name: "Hoofdmenu" });
		await userEvent.click(within(bar).getByRole("button", { name: /Projecten/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Kassa/ }));
		const project = await screen.findByRole("dialog", { name: "Kassa" });
		await userEvent.click(within(project).getByRole("button", { name: /advies\.pdf/ }));
		const page = await screen.findByRole("dialog", { name: "advies.pdf" });
		expect(await within(page).findByTestId("pdf-pages")).toBeInTheDocument();
	});

	it("zegt van een bestand dat de telefoon niet kan tonen wat het is en hoe groot", async () => {
		const page = await openAttachment({ [FILE]: { content: "", binary: true, size: 2048 } }, "uploads/x.bin");
		expect(await within(page).findByText(/kan dit soort bestand hier niet laten zien|kan dit bestand niet laten zien/)).toBeInTheDocument();
		expect(within(page).getByText(/2\.0 KB/)).toBeInTheDocument();
	});

	it("zegt in gewone woorden dat een bestand weg is", async () => {
		const page = await openAttachment({ [FILE]: () => errorReply(404, "WORKSPACE_FILE_NOT_FOUND", "x"), [ART("uploads/w.md")]: () => errorReply(404, "ARTIFACT_FILE_NOT_FOUND", "x") }, "uploads/w.md");
		expect(await within(page).findByRole("alert")).toHaveTextContent(/Dit bestand is weg/);
	});

	it("deelt of bewaart het bestand met het deelmenu van de telefoon", async () => {
		const share = vi.fn(async () => undefined);
		Object.defineProperty(window.navigator, "share", { configurable: true, value: share });
		Object.defineProperty(window.navigator, "canShare", { configurable: true, value: () => true });
		const page = await openAttachment({ [FILE]: { content: "hallo", binary: false, size: 5 } }, "uploads/t.txt");
		await within(page).findByText("hallo");
		await userEvent.click(within(page).getByRole("button", { name: "Delen of bewaren" }));
		await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
		expect((share.mock.calls[0] as unknown as [{ files: File[] }])[0].files[0]?.name).toBe("t.txt");
		Reflect.deleteProperty(window.navigator, "share");
		Reflect.deleteProperty(window.navigator, "canShare");
	});

	it("gaat met terug weer naar de chat", async () => {
		const page = await openAttachment({ [FILE]: { content: "hallo", binary: false, size: 5 } }, "uploads/t.txt");
		await userEvent.click(within(page).getByRole("button", { name: "Terug" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "t.txt" })).toBeNull());
		expect(screen.getByRole("dialog", { name: "Kassa" })).toBeInTheDocument();
	});
});
