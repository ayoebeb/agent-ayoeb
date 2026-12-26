import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../renderer/i18n/en.json";
import { copyText } from "./lib/clipboard";
import { resumesAt, usagePromptTitle } from "./lib/limit-prompts";
import { newId } from "./lib/uuid";
import { errorReply, fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

const here = dirname(fileURLToPath(import.meta.url));
const readCss = () => readFileSync(join(here, "pwa.css"), "utf8");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", "secret12");
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

/** A page without a secure context: crypto exists, crypto.randomUUID does not. */
function plainHttp() {
	vi.stubGlobal("crypto", { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
}

const baseRoutes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: "2026-12-22T09:00:00Z" })] },
	"GET /api/v1/sessions": { sessions: [] },
	"GET /api/v1/stand": { items: [], auto: [] },
	"GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review.")]),
};

async function openChat() {
	await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
	const chat = await screen.findByRole("dialog", { name: "Mer" });
	await within(chat).findByText("Status?");
	return chat;
}

describe("an id on a plain http page", () => {
	it("is a v4 id with crypto.randomUUID present, and without it", () => {
		expect(newId()).toMatch(UUID);
		plainHttp();
		const a = newId();
		expect(a).toMatch(UUID);
		expect(newId()).not.toBe(a);
	});

	it("still works where there is no crypto at all", () => {
		vi.stubGlobal("crypto", undefined);
		expect(newId()).toMatch(UUID);
	});

	it("lets a message go out with crypto.randomUUID missing", async () => {
		plainHttp();
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/sessions/mer-orch/conversation/messages": { turnId: "t1" } });
		renderApp();

		const chat = await openChat();
		await userEvent.type(within(chat).getByLabelText("Message"), "Hello from http");
		await userEvent.click(within(chat).getByRole("button", { name: "Send" }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		const sent = calls.find((call) => call.method === "POST");
		expect(sent?.body?.text).toBe("Hello from http");
		expect(String(sent?.body?.clientMessageId)).toMatch(UUID);
		expect(within(chat).queryByRole("alert")).not.toBeInTheDocument();
	});

	it("starts a task with crypto.randomUUID missing", async () => {
		plainHttp();
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/orchestrators/delegate": { workerId: "mer-2" } });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		await userEvent.click(await screen.findByRole("button", { name: "New task" }));
		const sheet = await screen.findByRole("dialog", { name: "New task" });
		await userEvent.click(await within(sheet).findByRole("radio", { name: /mer/i }));
		await userEvent.type(within(sheet).getByLabelText("Task"), "Update the price list");
		await userEvent.click(within(sheet).getByRole("button", { name: "Start" }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		expect(String(calls.find((call) => call.method === "POST")?.body?.clientRequestId)).toMatch(UUID);
	});

	it("copies without the clipboard API, which only secure pages have", async () => {
		vi.stubGlobal("navigator", { ...window.navigator, clipboard: undefined });
		const exec = vi.fn(() => true);
		Object.defineProperty(document, "execCommand", { value: exec, configurable: true });
		await expect(copyText("hello")).resolves.toBe(true);
		expect(exec).toHaveBeenCalledWith("copy");
	});
});

const usageItem = (overrides: Record<string, unknown> = {}) => ({
	kind: "usage_prompt",
	group: "you",
	projectId: "mer",
	projectName: "Mer",
	sessionId: "",
	key: "limit-1",
	title: "Codex usage",
	detail: "",
	who: "",
	status: "",
	review: "",
	since: "2026-12-18T10:00:00Z",
	...overrides,
});

const prompt = {
	id: "limit-1",
	provider: "codex",
	windowLabel: "usage",
	accountId: "acct-1",
	accountEmail: "a***@example.com",
	createdAt: "2026-12-18T10:00:00Z",
	sessions: [{ sessionId: "mer-orch", displayName: "Mer orchestrator", kind: "orchestrator", projectId: "mer" }],
	options: [
		{ accountId: "acct-2", email: "b***@example.com", plan: "", device: false, fiveHourUsedPercent: 10, weeklyUsedPercent: 20, full: false },
		{ accountId: "acct-3", email: "c***@example.com", plan: "", device: false, fiveHourUsedPercent: 100, weeklyUsedPercent: 90, full: true },
	],
};

describe("a Stand item without a chat", () => {
	it("uses the words of the desktop card", () => {
		expect(usagePromptTitle("Codex usage")).toBe(en["stand.auto.usagePrompt"].replace("{{limit}}", "Codex usage"));
		expect(resumesAt("14:30")).toBe(en["stand.auto.resumes"].replace("{{time}}", "14:30"));
		expect(en["usageLimitPrompt.wait"]).toBe("Wait for the reset");
		expect(en["usageLimitPrompt.chooseAccount"]).toBe("Switch to");
		expect(en["usageLimitPrompt.switchTo"]).toBe("Switch to {{account}}");
	});

	it("shows a usage limit as its question, not as 'Open chat' with an empty chat", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [], auto: [usageItem()] }, "GET /api/v1/agents/accounts/limit-prompts": { prompts: [prompt] } });
		renderApp();

		const hero = await screen.findByRole("region", { name: "Do now" });
		expect(hero).toHaveTextContent("Usage limit reached (Codex usage): switch account or wait");
		expect(hero).toHaveTextContent("Do now · Mer");
		expect(hero.textContent).not.toMatch(/·\s*$/);
		expect(screen.queryByText("Open chat")).not.toBeInTheDocument();
		expect(within(hero).getByRole("button", { name: "Switch account or wait" })).toBeInTheDocument();
	});

	it("moves the stopped sessions to the chosen account", async () => {
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [usageItem({ resumesAt: "2026-12-26T14:30:00Z" })] },
			"GET /api/v1/agents/accounts/limit-prompts": { prompts: [prompt] },
			"POST /api/v1/agents/accounts/limit-prompts/limit-1/switch": { ok: true, moved: ["mer-orch"], failed: [] },
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: "Switch account or wait" }));
		const sheet = await screen.findByRole("dialog", { name: /Usage limit reached/ });
		expect(await within(sheet).findByText("1 session stopped")).toBeInTheDocument();
		// An account at its own limit is not offered.
		expect(within(sheet).queryByText("c***@example.com")).not.toBeInTheDocument();
		await userEvent.click(within(sheet).getByRole("button", { name: "Switch to b***@example.com" }));

		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/switch"))).toBe(true));
		expect(calls.find((call) => call.path.endsWith("/switch"))?.body).toEqual({ accountId: "acct-2" });
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("can wait for the reset instead", async () => {
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [usageItem()] },
			"GET /api/v1/agents/accounts/limit-prompts": { prompts: [prompt] },
			"POST /api/v1/agents/accounts/limit-prompts/limit-1/wait": { ok: true },
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: "Switch account or wait" }));
		const sheet = await screen.findByRole("dialog", { name: /Usage limit reached/ });
		await userEvent.click(await within(sheet).findByRole("button", { name: "Wait for the reset" }));

		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/wait"))).toBe(true));
	});

	it("still offers to wait when the PC lists no other account", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [], auto: [usageItem()] },
			"GET /api/v1/agents/accounts/limit-prompts": { prompts: [] },
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: "Switch account or wait" }));
		const sheet = await screen.findByRole("dialog", { name: /Usage limit reached/ });
		expect(await within(sheet).findByText(/no other signed-in account/i)).toBeInTheDocument();
		expect(within(sheet).getByRole("button", { name: "Wait for the reset" })).toBeInTheDocument();
	});

	it("never offers 'Open chat' for another derived item that has no chat, and the line has no empty end", async () => {
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": {
				items: [standItem()],
				auto: [
					{ ...usageItem({ kind: "autopilot_parked", key: "e1", title: "Parked: pick a database", who: "" }) },
					{ ...usageItem({ kind: "worker", key: "w1", sessionId: "mer-1", title: "Worker asks: use Postgres?", who: "mer-1", status: "needs_input", group: "others" }) },
				],
			},
		});
		renderApp();

		const parked = await screen.findByText("Parked: pick a database");
		const row = parked.closest(".pwa-row-button") as HTMLElement;
		expect(row.tagName).toBe("DIV");
		expect(row.textContent).not.toMatch(/Open chat/);
		expect(within(row).getByText("Mer")).toBeInTheDocument();
		// One that has a chat keeps its button.
		const worker = (await screen.findByText("Worker asks: use Postgres?")).closest(".pwa-row-button") as HTMLElement;
		expect(worker.tagName).toBe("BUTTON");
		expect(worker).toHaveTextContent("Mer · mer-1 · Open chat");
	});
});

describe("a message that does not go out", () => {
	it("says so in one plain sentence, keeps the text and tries again on request", async () => {
		let attempts = 0;
		const calls = fakePc({
			...baseRoutes,
			"POST /api/v1/sessions/mer-orch/conversation/messages": () => {
				attempts += 1;
				return attempts === 1 ? errorReply(500, "INTERNAL", "panic: runtime error: invalid memory address") : { turnId: "t1" };
			},
		});
		renderApp();

		const chat = await openChat();
		await userEvent.type(within(chat).getByLabelText("Message"), "Please merge");
		await userEvent.click(within(chat).getByRole("button", { name: "Send" }));

		const notice = await within(chat).findByRole("alert");
		expect(notice).toHaveTextContent("Your message did not go out. Try again.");
		expect(notice.textContent).not.toMatch(/panic|runtime|500|INTERNAL/);
		expect(notice).toHaveClass("pwa-notice");
		expect(within(chat).getByLabelText("Message")).toHaveValue("Please merge");

		await userEvent.click(within(notice).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(2));
		await waitFor(() => expect(within(chat).queryByRole("alert")).not.toBeInTheDocument());
		expect(within(chat).getByLabelText("Message")).toHaveValue("");
	});

	it("hides a script error behind the same sentence", async () => {
		vi.stubGlobal("fetch", vi.fn());
		const { describeSendFailure, describeError } = await import("./lib/api");
		const raw = new TypeError("crypto.randomUUID is not a function. (In 'crypto.randomUUID()', 'crypto.randomUUID' is undefined)");
		expect(describeSendFailure(raw)).toBe("Your message did not go out. Try again.");
		expect(describeError(raw)).toBe("Something went wrong");
	});

	it("gives the banner the side margins of the message box", () => {
		const css = readCss();
		const block = /\.pwa-notice \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(block).toMatch(/margin:\s*0 12px/);
	});
});

describe("the header", () => {
	it("is not blurred by anything of our own: no filter, backdrop or mask reaches it", () => {
		const css = readCss();
		expect(css).not.toMatch(/backdrop-filter/);
		expect(css).not.toMatch(/(^|[^-\w])filter\s*:/m);
		// The one mask fades the edge of the sideways-scrolling tab strip, nothing else.
		const masked = [...css.matchAll(/([^{}]+)\{[^}]*mask-image[^}]*\}/g)].map((match) => match[1]?.trim());
		expect(masked).toEqual([".pwa-tabs"]);
	});
});

describe("Screen details", () => {
	it("is one quiet row in the Connection sheet that opens the measured values", async () => {
		fakePc({ ...baseRoutes });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: "Connection" }));
		const sheet = await screen.findByRole("dialog", { name: "Connection" });
		expect(within(sheet).queryByRole("list", { name: "Screen details" })).not.toBeInTheDocument();
		const row = within(sheet).getByRole("button", { name: "Screen details" });
		expect(row).toHaveClass("pwa-button-quiet");
		await userEvent.click(row);

		const details = within(sheet).getByLabelText("Screen details", { selector: "dl" });
		for (const label of ["Inner height", "Visual viewport height", "Visual viewport top", "100vh", "100dvh", "100lvh", "Screen height", "Safe area top", "Opened as", "Keyboard flag", "iOS version"]) {
			expect(within(details).getByText(label)).toBeInTheDocument();
		}
		await userEvent.click(row);
		expect(within(sheet).queryByLabelText("Screen details", { selector: "dl" })).not.toBeInTheDocument();
	});
});
