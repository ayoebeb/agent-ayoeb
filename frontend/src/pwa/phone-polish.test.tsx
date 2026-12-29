import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { visibleChips } from "./components/FilterChips";
import { ListSkeleton } from "./components/ListSkeleton";
import { focusableIn } from "./lib/dialog-focus";
import { errorReply, fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", "secret12");
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const baseRoutes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: "2026-12-22T09:00:00Z" })] },
	"GET /api/v1/sessions": { sessions: [session()] },
	"GET /api/v1/stand": { items: [], auto: [] },
	"GET /api/v1/autopilot": { runs: [] },
	"GET /api/v1/sessions/mer-orch/autopilot": { events: [], parked: [], warnings: [] },
	"GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review.")]),
};

const parkedItem = (overrides: Record<string, unknown> = {}) => ({
	kind: "autopilot_parked",
	group: "you",
	projectId: "mer",
	projectName: "Mer",
	sessionId: "mer-orch",
	key: "e1",
	title: "Parked: pick a database",
	detail: "Two options fit, and the choice is yours.\nPostgres is the safer one.",
	who: "",
	status: "",
	review: "",
	since: "2026-12-18T10:00:00Z",
	...overrides,
});

async function openChat() {
	await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
	const row = await screen.findByRole("button", { name: /Mer/ });
	await userEvent.click(row);
	const chat = await screen.findByRole("dialog", { name: "Mer" });
	await within(chat).findByText("Status?");
	return { chat, row };
}

describe("the Do now card of an item AO derived itself", () => {
	it("says why it is on top and how long it has waited, with no empty end", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [], auto: [parkedItem()] } });
		renderApp();

		const hero = await screen.findByRole("region", { name: "Do now" });
		expect(within(hero).getByText("Parked: pick a database")).toBeInTheDocument();
		expect(within(hero).getByText("Two options fit, and the choice is yours.")).toBeInTheDocument();
		expect(hero).not.toHaveTextContent("Postgres is the safer one");
		expect(hero.querySelector(".pwa-meta")?.textContent).toMatch(/^Do now · Mer · \d+[mhd]$/);
	});
});

describe("answering from the Stand", () => {
	it("shows Sending… on the big button, then a short Sent line", async () => {
		const inner = fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [standItem()], auto: [] }, "POST /api/v1/stand/projects/mer/items/merge-42/answer": {} });
		const realFetch = globalThis.fetch;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" ? gate.then(() => realFetch(input, init)) : realFetch(input, init)));
		renderApp();

		const hero = await screen.findByRole("region", { name: "Do now" });
		await userEvent.click(within(hero).getByRole("button", { name: /Ship it/ }));
		const sending = await within(hero).findByRole("button", { name: "Sending…" });
		expect(sending).toBeDisabled();

		release();
		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(inner.filter((call) => call.method === "POST")).toHaveLength(1);
	});
});

describe("the chips of the Stand", () => {
	it("leave out a section with nothing in it, unless it is the one chosen", () => {
		const chips = [
			{ id: "decide", label: "Decide", count: 2 },
			{ id: "test", label: "Test", count: 0 },
			{ id: "later", label: "Later", count: 0 },
		];
		expect(visibleChips(chips, null).map((chip) => chip.id)).toEqual(["decide"]);
		expect(visibleChips(chips, "later").map((chip) => chip.id)).toEqual(["decide", "later"]);
	});

	it("bring the chosen chip into view", async () => {
		const scrollIntoView = vi.fn();
		HTMLElement.prototype.scrollIntoView = scrollIntoView;
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [standItem(), standItem({ id: "t1", category: "test", title: "Try it", options: [] })], auto: [] } });
		renderApp();

		const chips = await screen.findByRole("group", { name: "Sections" });
		scrollIntoView.mockClear();
		await userEvent.click(within(chips).getByRole("button", { name: /^Test/ }));
		await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
		const lastCall = scrollIntoView.mock.contexts[scrollIntoView.mock.contexts.length - 1] as HTMLElement;
		expect(lastCall).toHaveAttribute("aria-pressed", "true");
	});
});

describe("the tab bar", () => {
	it("speaks the number of things that wait after the name", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [standItem()], auto: [] } });
		renderApp();

		const tab = await screen.findByRole("button", { name: /^Stand/ });
		await waitFor(() => expect(tab).toHaveAccessibleName("Stand, 1 waiting"));
		// The visible number is not read twice.
		expect(tab.querySelector(".pwa-badge")).toHaveAttribute("aria-hidden", "true");
	});
});

describe("waiting for a list", () => {
	it("keeps the shape of the rows, and says it is busy", () => {
		render(<ListSkeleton rows={3} />);
		const busy = screen.getByRole("status", { name: "Loading" });
		expect(busy).toHaveAttribute("aria-busy", "true");
		expect(busy.querySelectorAll(".pwa-sk-row")).toHaveLength(3);
	});
});

describe("a list that does not load", () => {
	function failOnce(ok: unknown) {
		let attempts = 0;
		return { calls: () => attempts, reply: () => (++attempts === 1 ? errorReply(503, "UNAVAILABLE", "The PC is busy.") : ok) };
	}

	it.each([
		["Stand", "/api/v1/stand", { items: [standItem()], auto: [] }, "Merge the login fix?"],
		["Chats", "/api/v1/orchestrators", baseRoutes["GET /api/v1/orchestrators"], "Mer"],
		["Workers", "/api/v1/sessions", baseRoutes["GET /api/v1/sessions"], "Fix login"],
	])("%s offers Try again and shows the list after it", async (tab, path, ok, text) => {
		const flaky = failOnce(ok);
		fakePc({ ...baseRoutes, [`GET ${path}`]: flaky.reply });
		renderApp();
		if (tab !== "Stand") await userEvent.click(await screen.findByRole("button", { name: new RegExp(`^${tab}`) }));

		const notice = await screen.findByRole("alert");
		await userEvent.click(within(notice).getByRole("button", { name: "Try again" }));
		expect(await screen.findAllByText(new RegExp(text))).not.toHaveLength(0);
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
		expect(flaky.calls()).toBeGreaterThanOrEqual(2);
	});

	it("gives a chat that is gone no Try again", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/sessions/mer-orch/conversation": () => errorReply(404, "NOT_FOUND", "gone") });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
		const chat = await screen.findByRole("dialog", { name: "Mer" });
		expect(await within(chat).findByText("This chat is gone.")).toBeInTheDocument();
		expect(within(chat).queryByRole("button", { name: "Try again" })).toBeNull();
	});
});

describe("a dialog and the keyboard", () => {
	it("takes focus, keeps Tab inside, closes on Escape and gives focus back to what opened it", async () => {
		fakePc({ ...baseRoutes });
		renderApp();
		const { chat, row } = await openChat();

		// Focus is on the dialog itself, not on the message box: no keyboard comes up by itself.
		expect(chat).toHaveFocus();
		expect(within(chat).getByLabelText("Message")).not.toHaveFocus();

		const items = focusableIn(chat);
		const last = items[items.length - 1];
		last.focus();
		await userEvent.tab();
		expect(items[0]).toHaveFocus();
		await userEvent.tab({ shift: true });
		expect(last).toHaveFocus();

		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mer" })).toBeNull());
		expect(row).toHaveFocus();
	});

	it("closes only the sheet on Escape when a sheet is open over a chat", async () => {
		fakePc({ ...baseRoutes });
		renderApp();
		const { chat } = await openChat();

		await userEvent.click(within(chat).getByRole("button", { name: "Autonomous" }));
		const sheet = await screen.findByRole("dialog", { name: "Autonomous" });
		expect(sheet).toHaveFocus();
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Autonomous" })).toBeNull());
		expect(screen.getByRole("dialog", { name: "Mer" })).toBeInTheDocument();
	});

	it("names the close button of a Stand card Close", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [standItem()], auto: [] } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /Other choices/ }));
		const card = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		expect(within(card).getByRole("button", { name: "Close" })).toBeInTheDocument();
	});
});

describe("sending a message", () => {
	it("shows the Send button busy while the message is on its way", async () => {
		fakePc({ ...baseRoutes, "POST /api/v1/sessions/mer-orch/conversation/messages": { turnId: "t1" } });
		const realFetch = globalThis.fetch;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" ? gate.then(() => realFetch(input, init)) : realFetch(input, init)));
		renderApp();
		const { chat } = await openChat();

		await userEvent.type(within(chat).getByLabelText("Message"), "Please merge");
		const send = within(chat).getByRole("button", { name: "Send" });
		await userEvent.click(send);
		await waitFor(() => expect(send).toHaveAttribute("aria-busy", "true"));
		expect(send.querySelector(".pwa-spin")).not.toBeNull();

		release();
		await waitFor(() => expect(send).toHaveAttribute("aria-busy", "false"));
	});
});

describe("Reply, Later and Done on a Stand card", () => {
	async function openCard() {
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [standItem()], auto: [] } });
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /Other choices/ }));
		return screen.findByRole("dialog", { name: "Merge the login fix?" });
	}

	it("are three buttons in one row: Reply and Later filled, Done an outline kept apart", async () => {
		const card = await openCard();
		const reply = within(card).getByRole("button", { name: "Reply" });
		const later = within(card).getByRole("button", { name: "Later" });
		const done = within(card).getByRole("button", { name: "Done" });

		expect(reply.parentElement).toBe(later.parentElement);
		expect(reply.parentElement).toBe(done.parentElement);
		expect([...(reply.parentElement?.children ?? [])]).toEqual([reply, later, done]);
		expect(reply).toHaveClass("pwa-button-secondary");
		expect(later).toHaveClass("pwa-button-secondary");
		expect(done).toHaveClass("pwa-button-outline");
		expect(done).not.toHaveClass("pwa-button-secondary");
		expect(done).not.toHaveClass("pwa-button-quiet");
	});

	it("keep the Reply button's pressed state readable", async () => {
		const card = await openCard();
		const reply = within(card).getByRole("button", { name: "Reply" });
		expect(reply).toHaveAttribute("aria-pressed", "false");
		await userEvent.click(reply);
		expect(reply).toHaveAttribute("aria-pressed", "true");
	});

	it("are at least 44px high, on one line, and Done is set apart, in both themes", () => {
		const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "pwa.css"), "utf8").replace(/\r\n/g, "\n");
		const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()>*+]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
		const px = (block: string, prop: string) => Number(new RegExp(`${prop}: (\\d+(?:\\.\\d+)?)px`).exec(block)?.[1] ?? 0);

		expect(px(rule(".pwa-button"), "min-height")).toBeGreaterThanOrEqual(44);
		expect(rule(".pwa-row-even > .pwa-button")).toContain("white-space: nowrap");
		// Done: 24px from the button before it (a 10px gap and 14px of margin), an outline with an edge that shows in dark and light.
		expect(px(rule(".pwa-row-even > .pwa-button-outline"), "margin-left")).toBeGreaterThanOrEqual(14);
		const outline = rule(".pwa-button-outline");
		expect(outline).toContain("border: 1.5px solid var(--pwa-edge)");
		expect(outline).toContain("background: transparent");
		expect(css).toMatch(/--pwa-edge: oklch\(1 0 0 \/ 28%\)/);
		expect(css).toMatch(/:root\[data-theme="light"\] \{[^}]*--pwa-edge: oklch\(0\.58 0 0\)/);
	});
});

describe("a button on a sheet or a notice stands out from it, in dark and in light", () => {
	const dir = dirname(fileURLToPath(import.meta.url));
	const css = readFileSync(join(dir, "pwa.css"), "utf8").replace(/\r\n/g, "\n");
	const tokens = readFileSync(join(dir, "..", "styles", "tokens.css"), "utf8").replace(/\r\n/g, "\n");
	/** The lightness values of one token, in file order: the first is the dark theme, the second the light one. */
	const lightness = (source: string, name: string) => [...source.matchAll(new RegExp(`(?:^|\\s)--${name}:\\s*oklch\\(([\\d.]+)`, "g"))].map((match) => Number(match[1]));
	const shares = [...css.matchAll(/--pwa-surface-share:\s*(\d+)%/g)].map((match) => Number(match[1]) / 100);
	/** A button is its surface mixed toward the text colour: that mix, as a lightness. */
	const buttonLightness = (surface: number, foreground: number, share: number) => surface * share + foreground * (1 - share);

	it("has one step per theme", () => {
		expect(shares).toHaveLength(2);
		expect(lightness(tokens, "popover")).toHaveLength(2);
		expect(lightness(tokens, "foreground")).toHaveLength(2);
		expect(lightness(css, "pwa-need-bg")).toHaveLength(2);
	});

	it.each([
		["dark", 0, 0.08],
		["light", 1, 0.03],
	])("is clearly different from the sheet and from a notice in %s mode", (_theme, at, least) => {
		const foreground = lightness(tokens, "foreground")[at];
		const sheet = lightness(tokens, "popover")[at];
		const notice = lightness(css, "pwa-need-bg")[at];
		expect(Math.abs(buttonLightness(sheet, foreground, shares[at]) - sheet)).toBeGreaterThanOrEqual(least);
		expect(Math.abs(buttonLightness(notice, foreground, shares[at]) - notice)).toBeGreaterThanOrEqual(least);
	});

	it("is no longer the secondary fill, which was the sheet's own colour in dark mode", () => {
		// The old fill (--secondary) against the sheet (--popover), dark: the bug.
		expect(Math.abs(lightness(tokens, "secondary")[0] - lightness(tokens, "popover")[0])).toBeLessThan(0.01);
		const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
		for (const selector of [".pwa-button-secondary", ".pwa-button-danger", ".pwa-grab"]) {
			const body = rule(selector);
			expect(body, selector).toContain("color-mix(in oklch, var(--pwa-surface, var(--popover)) var(--pwa-surface-share), var(--foreground))");
			// The plain fill stays only as the fallback for a browser without color-mix; the mix is the last word.
			const fills = [...body.matchAll(/background: ([^;]+);/g)].map((match) => match[1]);
			expect(fills[fills.length - 1], selector).toContain("color-mix(");
		}
		// On a notice the surface is the notice's own colour.
		expect(rule(".pwa-error")).toContain("--pwa-surface: var(--pwa-need-bg)");
		expect(rule(".pwa-notice")).toContain("--pwa-surface: var(--pwa-need-bg)");
	});
});
