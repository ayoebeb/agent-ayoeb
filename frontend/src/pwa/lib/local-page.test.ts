import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { describeShareError, openLocalPage, type LocalPage } from "./local-page";

const page: LocalPage = { kind: "local-page", port: 3000, path: "/login?next=%2Fa#top" };
const origin = "https://pc.tail1234.ts.net:23000";

function fakeTab(overrides: Record<string, unknown> = {}) {
	return { closed: false, location: { replace: vi.fn() }, document: { title: "", body: { textContent: "" } }, close: vi.fn(), ...overrides };
}

describe("openLocalPage", () => {
	it("opens the tab before it asks the PC, and keeps path, query and hash", async () => {
		const order: string[] = [];
		const tab = fakeTab();
		const open = vi.fn(() => {
			order.push("open");
			return tab as unknown as Window;
		});
		const post = vi.fn(async () => {
			order.push("ask");
			return { origin };
		});

		const outcome = await openLocalPage({ post } as never, page, open);

		expect(order).toEqual(["open", "ask"]);
		expect(open).toHaveBeenCalledWith("about:blank", "_blank");
		expect(post).toHaveBeenCalledWith("/api/v1/phone-links/share", { port: 3000 });
		expect(tab.location.replace).toHaveBeenCalledWith(`${origin}/login?next=%2Fa#top`);
		expect(outcome).toEqual({ kind: "opened" });
	});

	it("opens the tab in the same tick as the call, never after an await", () => {
		const open = vi.fn(() => null);
		void openLocalPage({ post: () => new Promise(() => undefined) } as never, page, open);
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("hands back the address to tap when no tab could be opened", async () => {
		const post = vi.fn(async () => ({ origin }));
		expect(await openLocalPage({ post } as never, page, () => null)).toEqual({ kind: "ready", url: `${origin}/login?next=%2Fa#top` });
		expect(await openLocalPage({ post } as never, page, () => { throw new Error("blocked"); })).toMatchObject({ kind: "ready" });
	});

	it("hands back the address when the tab was closed meanwhile or cannot be navigated", async () => {
		const post = async () => ({ origin });
		expect(await openLocalPage({ post } as never, page, () => fakeTab({ closed: true }) as unknown as Window)).toMatchObject({ kind: "ready" });
		const stuck = fakeTab({ location: { replace: () => { throw new Error("cross-origin"); } } });
		expect(await openLocalPage({ post } as never, page, () => stuck as unknown as Window)).toMatchObject({ kind: "ready" });
	});

	it("closes the empty tab and explains when the PC refuses", async () => {
		const tab = fakeTab();
		const post = async () => {
			throw new ApiError(409, "NOTHING_RUNNING", "Nothing is running on that port on your PC.");
		};
		const outcome = await openLocalPage({ post } as never, page, () => tab as unknown as Window);
		expect(outcome).toEqual({ kind: "failed", message: "Er draait niets op poort 3000 op je pc." });
		expect(tab.close).toHaveBeenCalled();
		expect(tab.location.replace).not.toHaveBeenCalled();
	});

	it("survives a tab that cannot be written to or closed", async () => {
		const bad = fakeTab({ document: { set title(_: string) { throw new Error("no"); }, body: null }, close: () => { throw new Error("no"); } });
		const failing = async () => { throw new ApiError(0, undefined, "Cannot reach your PC"); };
		expect(await openLocalPage({ post: failing } as never, page, () => bad as unknown as Window)).toMatchObject({ kind: "failed" });
	});
});

describe("describeShareError", () => {
	it.each([
		[new ApiError(409, "NOTHING_RUNNING", "x"), "Er draait niets op poort 3000 op je pc."],
		[new ApiError(503, "TAILSCALE_UNAVAILABLE", "x"), "Tailscale is niet beschikbaar op je pc. Zet het daar aan en probeer het opnieuw."],
		[new ApiError(403, "PORT_REFUSED", "x"), "Dit adres hoort bij Ayo zelf en kan hier niet worden geopend."],
		[new ApiError(400, "INVALID_PORT", "x"), "Dit is geen geldig adres."],
		[new ApiError(404, "ROUTE_NOT_FOUND", "x"), "Werk Ayo op je pc bij om deze pagina op je telefoon te openen."],
		[new ApiError(0, undefined, "x"), "Je pc is niet bereikbaar. Staat Ayo aan, en staat Verbinden met je telefoon aan?"],
		[new ApiError(500, "SHARE_FAILED", "Could not share this page."), "Could not share this page."],
	])("%#", (error, message) => {
		expect(describeShareError(error, 3000)).toBe(message);
	});
});
