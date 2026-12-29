import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

const PASSWORD = "secret12";

function signedIn() {
	window.localStorage.setItem("ao.pwa.password", PASSWORD);
}

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const baseRoutes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer"), project("yoobi", "Yoobi")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: "2026-12-22T09:00:00Z" })] },
	"GET /api/v1/sessions": { sessions: [session()] },
	"GET /api/v1/stand": { items: [standItem()], auto: [] },
	"GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review.")]),
};

describe("signing in", () => {
	it("asks for the password first, and keeps a correct one on the phone", async () => {
		const calls = fakePc({ ...baseRoutes });
		renderApp();

		const field = await screen.findByLabelText("Connection password");
		await userEvent.type(field, `  ${PASSWORD} `);
		await userEvent.click(screen.getByRole("button", { name: "Connect" }));

		await screen.findByRole("navigation", { name: "Main" });
		expect(window.localStorage.getItem("ao.pwa.password")).toBe(PASSWORD);
		expect(calls[0]?.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
	});

	it("says so when the password is wrong and keeps nothing", async () => {
		fakePc({ ...baseRoutes, "GET /api/v1/orchestrators": { __status: 401 } });
		renderApp();

		await userEvent.type(await screen.findByLabelText("Connection password"), "nope");
		await userEvent.click(screen.getByRole("button", { name: "Connect" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(/password is wrong/i);
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
	});

	it("goes back to the password screen when the PC changes the password", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { __status: 401 } });
		renderApp();

		expect(await screen.findByText(/password was changed/i)).toBeInTheDocument();
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
	});
});

describe("header and log out", () => {
	it("shows whether the PC is online", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();
		await waitFor(() => expect(screen.getByRole("button", { name: "Connection" })).toHaveTextContent("PC online"));
	});

	it("shows PC offline when it does not answer", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/projects": { __status: 503 } });
		renderApp();
		await waitFor(() => expect(screen.getByRole("button", { name: "Connection" })).toHaveTextContent("PC offline"));
	});

	it("logs out and forgets the password", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: "Connection" }));
		await userEvent.click(within(screen.getByRole("dialog", { name: "Connection" })).getByRole("button", { name: "Log out" }));

		expect(await screen.findByLabelText("Connection password")).toBeInTheDocument();
		expect(window.localStorage.getItem("ao.pwa.password")).toBeNull();
	});
});

describe("Stand", () => {
	it("shows the Do now card, the chips with their counts, and the cards", async () => {
		signedIn();
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": {
				items: [
					standItem(),
					standItem({ id: "check-ui", category: "test", title: "Try the new login page", options: [], detail: "" }),
					standItem({ id: "later-1", category: "later", title: "Tidy the docs", options: [], detail: "" }),
					standItem({ id: "others-1", group: "others", category: undefined, title: "CI is running", options: [], detail: "" }),
				],
				auto: [],
			},
		});
		renderApp();

		const doNow = await screen.findByRole("region", { name: "Do now" });
		expect(within(doNow).getByText("Merge the login fix?")).toBeInTheDocument();
		expect(within(doNow).getByText("Ship it")).toBeInTheDocument();

		const chips = screen.getByRole("group", { name: "Sections" });
		for (const [label, count] of [["Decide", "1"], ["Test", "1"], ["Waiting", "1"], ["Later", "1"]]) {
			expect(within(chips).getByRole("button", { name: new RegExp(`^${label} ${count}$`) })).toBeInTheDocument();
		}
		// A section with nothing in it has no chip.
		expect(within(chips).queryByRole("button", { name: /^Do yourself/ })).toBeNull();

		await userEvent.click(within(chips).getByRole("button", { name: /^Test/ }));
		expect(screen.getByText("Try the new login page")).toBeInTheDocument();
		expect(screen.queryByText("Tidy the docs")).not.toBeInTheDocument();
	});

	it("says when nothing needs you", async () => {
		signedIn();
		fakePc({ ...baseRoutes, "GET /api/v1/stand": { items: [], auto: [] } });
		renderApp();
		expect(await screen.findByText("Nothing needs you")).toBeInTheDocument();
	});

	it("opens a card full screen and answers with a big option button", async () => {
		signedIn();
		const calls = fakePc({
			...baseRoutes,
			"POST /api/v1/stand/projects/mer/items/merge-42/answer": { item: {} },
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		const detail = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		expect(within(detail).getByText(/Merging closes the issue/)).toBeInTheDocument();
		expect(within(detail).getByRole("button", { name: /Wait a day/ })).toBeInTheDocument();

		await userEvent.click(within(detail).getByRole("button", { name: /Ship it/ }));

		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Merge the login fix?" })).not.toBeInTheDocument());
		const answer = calls.find((call) => call.method === "POST");
		expect(answer?.body).toEqual({ kind: "option", option: 0, revision: "r1" });
		expect(answer?.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
	});

	it("sends a reply of any length, with a photo", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/stand/projects/mer/items/merge-42/answer": { item: {} } });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		const detail = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		const long = "Please also check the mobile layout. ".repeat(200);
		await userEvent.click(within(detail).getByRole("button", { name: "Reply" }));
		await userEvent.click(within(detail).getByLabelText("Reply"));
		await userEvent.paste(long);
		await userEvent.upload(within(detail).getByLabelText("Attach a photo or screenshot"), new File(["pixels"], "shot.png", { type: "image/png" }));
		expect(await within(detail).findByAltText("shot.png")).toBeInTheDocument();
		await userEvent.click(within(detail).getByRole("button", { name: "Send reply" }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		const answer = calls.find((call) => call.method === "POST");
		expect(answer?.body).toMatchObject({ kind: "text", revision: "r1", attachments: [{ mimeType: "image/png" }] });
		expect((answer?.body?.text as string).length).toBe(long.trim().length);
		expect(answer?.headers.get("X-AO-Attachment-Upload")).toBe("1");
	});

	it("marks done, and keeps an item for later", async () => {
		signedIn();
		const calls = fakePc({
			...baseRoutes,
			"POST /api/v1/stand/projects/mer/items/merge-42/answer": {},
			"POST /api/v1/stand/projects/mer/items/merge-42/keep": {},
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		await userEvent.click(within(await screen.findByRole("dialog", { name: "Merge the login fix?" })).getByRole("button", { name: "Done" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/answer"))).toBe(true));
		expect(calls.find((call) => call.path.endsWith("/answer"))?.body).toEqual({ kind: "done", revision: "r1" });

		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		await userEvent.click(within(await screen.findByRole("dialog", { name: "Merge the login fix?" })).getByRole("button", { name: "Later" }));
		await waitFor(() => expect(calls.some((call) => call.path.endsWith("/keep"))).toBe(true));
		expect(calls.find((call) => call.path.endsWith("/keep"))?.body).toEqual({ revision: "r1" });
	});

	it("asks for a second step when the item says so", async () => {
		signedIn();
		const calls = fakePc({
			...baseRoutes,
			"GET /api/v1/stand": { items: [standItem({ confirm: true })], auto: [] },
			"POST /api/v1/stand/projects/mer/items/merge-42/answer": {},
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		const detail = await screen.findByRole("dialog", { name: "Merge the login fix?" });
		await userEvent.click(within(detail).getByRole("button", { name: /Ship it/ }));
		expect(calls.some((call) => call.method === "POST")).toBe(false);

		await userEvent.click(within(within(detail).getByRole("alertdialog")).getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
	});

	it("opens the chat of a wait AO derived itself", async () => {
		signedIn();
		fakePc({
			...baseRoutes,
			"GET /api/v1/stand": {
				items: [],
				auto: [{ kind: "worker", group: "you", projectId: "mer", projectName: "Mer", sessionId: "mer-orch", key: "k1", title: "Worker asks: use Postgres?", detail: "", who: "mer-1", status: "needs_input", review: "" }],
			},
		});
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Worker asks: use Postgres\?/ }));
		const chat = await screen.findByRole("dialog", { name: "Mer" });
		expect(await within(chat).findByText("Two PRs wait for review.")).toBeInTheDocument();
	});
});

describe("Chats", () => {
	it("lists a chat per project with its last message, and opens it", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/sessions/mer-orch/conversation/messages": { turnId: "t1" } });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		const row = await screen.findByRole("button", { name: /Mer/ });
		await waitFor(() => expect(row).toHaveTextContent("Two PRs wait for review."));
		expect(screen.getByText(/Only projects on this PC are shown/)).toBeInTheDocument();

		await userEvent.click(row);
		const chat = await screen.findByRole("dialog", { name: "Mer" });
		expect(await within(chat).findByText("Status?")).toBeInTheDocument();

		await userEvent.type(within(chat).getByLabelText("Message"), "Merge it please");
		await userEvent.click(within(chat).getByRole("button", { name: "Send" }));

		expect(await within(chat).findByText("Merge it please")).toBeInTheDocument();
		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		const sent = calls.find((call) => call.method === "POST");
		expect(sent?.body?.text).toBe("Merge it please");
		expect(typeof sent?.body?.clientMessageId).toBe("string");
	});
});

describe("Workers", () => {
	it("lists running workers with a status dot, project and age", async () => {
		signedIn();
		fakePc({ ...baseRoutes });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		const row = await screen.findByRole("button", { name: /Fix login/ });
		expect(row).toHaveTextContent("Mer · Working");
		expect(row.querySelector(".pwa-spin")).not.toBeNull();
	});

	it("starts a new task on a project", async () => {
		signedIn();
		const calls = fakePc({ ...baseRoutes, "POST /api/v1/orchestrators/delegate": { workerId: "mer-2" } });
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		await userEvent.click(await screen.findByRole("button", { name: "New task" }));
		const sheet = await screen.findByRole("dialog", { name: "New task" });
		await userEvent.click(await within(sheet).findByRole("radio", { name: /yoobi/i }));
		await userEvent.type(within(sheet).getByLabelText("Task"), "Update the price list");
		await userEvent.click(within(sheet).getByRole("button", { name: "Start" }));

		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		const started = calls.find((call) => call.method === "POST");
		expect(started?.path).toBe("/api/v1/orchestrators/delegate");
		expect(started?.body).toMatchObject({ projectId: "yoobi", brief: "Update the price list", mode: "chat" });
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "New task" })).not.toBeInTheDocument());
	});
});
