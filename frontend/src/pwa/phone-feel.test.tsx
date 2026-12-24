import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { fakePc, message, project, session, snapshot, standItem } from "./test-pc";

// How the phone app feels, as far as a test can tell: nothing redraws without news,
// a tab is still there when it comes back, and a new message leaves the others alone.
// The times are written out here and do not depend on today's date.

const PASSWORD = "secret12";
const THEN = "2030-01-02T09:00:00Z";

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", PASSWORD);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

let conversation = snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review.")]);

const routes = () => ({
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: THEN })] },
	"GET /api/v1/sessions": { sessions: [] },
	"GET /api/v1/stand": { items: [standItem()], auto: [] },
	"GET /api/v1/autopilot": { runs: [] },
	"GET /api/v1/sessions/mer-orch/autopilot": { events: [], parked: [], warnings: [] },
	"GET /api/v1/sessions/mer-orch/conversation": () => conversation,
});

function mount() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
	const commits = { count: 0 };
	render(
		<QueryClientProvider client={client}>
			<Profiler id="app" onRender={() => commits.count++}>
				<App />
			</Profiler>
		</QueryClientProvider>,
	);
	return { client, commits };
}

describe("tabs", () => {
	it("keep what they showed: the screen is the same one when the tab comes back, and the others are only hidden", async () => {
		fakePc(routes());
		mount();
		await screen.findByRole("region", { name: "Do now" });
		const stand = document.querySelectorAll(".pwa-tabpanel");
		// a tab that was never opened is not built
		expect(stand).toHaveLength(1);
		const list = document.querySelector(".pwa-tabpanel .pwa-scroll");
		expect(list).not.toBeNull();

		await userEvent.click(screen.getByRole("button", { name: /^Chats/ }));
		await screen.findByRole("button", { name: /Mer/ });
		const panels = [...document.querySelectorAll<HTMLElement>(".pwa-tabpanel")];
		expect(panels).toHaveLength(2);
		expect(panels[0]!.getAttribute("data-active")).toBe("false");
		expect(panels[0]!.getAttribute("aria-hidden")).toBe("true");
		expect(panels[0]!.hasAttribute("inert")).toBe(true);
		expect(panels[1]!.getAttribute("data-active")).toBe("true");

		await userEvent.click(screen.getByRole("button", { name: /Stand/ }));
		expect(document.querySelector(".pwa-tabpanel .pwa-scroll")).toBe(list);
		expect(document.querySelectorAll(".pwa-tabpanel")).toHaveLength(2);
		expect(screen.getByRole("region", { name: "Do now" })).toBeInTheDocument();
	});
});

describe("a poll that brings nothing new", () => {
	it("draws nothing again, and a poll with one new message leaves the old messages as they are", async () => {
		conversation = snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review.")]);
		const calls = fakePc(routes());
		const { client, commits } = mount();
		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
		const chat = within(await screen.findByRole("dialog", { name: /Mer/ }));
		await chat.findByText("Two PRs wait for review.");
		await waitFor(() => expect(document.querySelectorAll(".pwa-md").length).toBeGreaterThan(0));
		await new Promise((resolve) => setTimeout(resolve, 50));

		const asked = () => calls.filter((call) => call.path === "/api/v1/sessions/mer-orch/conversation").length;
		const beforeAsked = asked();
		const beforeCommits = commits.count;
		for (let i = 0; i < 3; i++) await client.refetchQueries({ queryKey: ["conversation", "mer-orch"] });
		expect(asked()).toBeGreaterThanOrEqual(beforeAsked + 3); // the PC was asked every time
		expect(commits.count).toBe(beforeCommits); // and nothing was drawn

		// one new message: only it is added
		const inner = document.querySelector(".pwa-messages-inner")!;
		const first = inner.firstElementChild!;
		const records: MutationRecord[] = [];
		const observer = new MutationObserver((batch) => records.push(...batch));
		observer.observe(inner, { childList: true, subtree: true });
		conversation = snapshot([message(1, "user", "Status?"), message(2, "assistant", "Two PRs wait for review."), message(3, "assistant", "A third one just came in.")]);
		await client.refetchQueries({ queryKey: ["conversation", "mer-orch"] });
		await chat.findByText("A third one just came in.");
		observer.disconnect();
		expect(inner.firstElementChild).toBe(first);
		expect(records.some((record) => record.removedNodes.length > 0 && record.target === inner)).toBe(false);
	});
});
