import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StandItem } from "../../lib/stand";
import { TooltipProvider } from "../ui/tooltip";
import { StandItemCard } from "./StandItemCard";

const mocks = vi.hoisted(() => ({
	navigate: vi.fn(),
	post: vi.fn(),
	hostPost: vi.fn(),
	writeText: vi.fn(),
	openExternal: vi.fn(),
	openSessionLink: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => mocks.navigate,
}));
vi.mock("../../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/api-client")>()),
	apiClient: { POST: mocks.post },
}));
vi.mock("../../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/host-clients")>()),
	clientForHost: () => ({ POST: mocks.hostPost }),
}));
vi.mock("../../lib/bridge", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../lib/bridge")>();
	return {
		...original,
		aoBridge: { ...original.aoBridge, clipboard: { writeText: mocks.writeText }, app: { ...original.aoBridge.app, openExternal: mocks.openExternal } },
	};
});
vi.mock("../../lib/use-session-link-navigation", () => ({ useSessionLinkNavigation: () => mocks.openSessionLink }));

const NOW = Date.parse("2026-11-30T12:00:00Z");

const item = (over: Partial<StandItem> = {}): StandItem => ({
	hostId: "local",
	projectId: "mer",
	projectName: "Mercury",
	sessionId: "mer-1",
	id: "merge-42",
	group: "you",
	title: "Merge the invoice export?",
	detail: "CI is green.",
	who: "",
	link: "",
	options: [{ label: "Merge now", recommended: true }, { label: "Wait", recommended: false }],
	command: "",
	confirm: false,
	answer: "",
	createdAt: "2026-11-30T11:00:00Z",
	updatedAt: "2026-11-30T11:55:00Z",
	...over,
});

function renderCard(value: StandItem, props: { showProject?: boolean } = {}) {
	const client = new QueryClient();
	const view = (next: StandItem) => (
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<ul>
					<StandItemCard item={next} now={NOW} {...props} />
				</ul>
			</TooltipProvider>
		</QueryClientProvider>
	);
	const result = render(view(value));
	return { rerender: (next: StandItem) => result.rerender(view(next)) };
}

const answerRequest = (body: object) => [
	"/api/v1/stand/projects/{projectId}/items/{itemId}/answer",
	{ params: { path: { projectId: "mer", itemId: "merge-42" } }, body: { ...body, updatedAt: "2026-11-30T11:55:00Z" } },
];

describe("StandItemCard", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.post.mockResolvedValue({ error: undefined });
		mocks.hostPost.mockResolvedValue({ error: undefined });
		mocks.writeText.mockResolvedValue(undefined);
	});

	it("shows the project, age, detail and marks the recommended option", () => {
		renderCard(item(), { showProject: true });
		expect(screen.getByTestId("stand-project")).toHaveTextContent("Mercury");
		expect(screen.getByTestId("stand-item")).toHaveTextContent("5m");
		expect(screen.getByTestId("stand-item")).toHaveTextContent("CI is green.");
		expect(screen.getByRole("button", { name: /Merge now/ })).toHaveTextContent("recommended");
		expect(screen.getByRole("button", { name: "Wait" })).not.toHaveTextContent("recommended");
	});

	it("sends the picked option, Done and a written answer", async () => {
		renderCard(item());
		await userEvent.click(screen.getByRole("button", { name: "Wait" }));
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		await userEvent.click(screen.getByRole("button", { name: "Reply" }));
		await userEvent.type(screen.getByRole("textbox"), "  Tomorrow  ");
		await userEvent.click(screen.getByRole("button", { name: "Send" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
		expect(mocks.post.mock.calls).toEqual([
			answerRequest({ kind: "option", option: 1 }),
			answerRequest({ kind: "done" }),
			answerRequest({ kind: "text", text: "Tomorrow" }),
		]);
		expect(mocks.hostPost).not.toHaveBeenCalled();
	});

	it("answers on the computer the item came from", async () => {
		renderCard(item({ hostId: "box" }));
		await userEvent.click(screen.getByRole("button", { name: "Wait" }));
		await waitFor(() => expect(mocks.hostPost).toHaveBeenCalledTimes(1));
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("asks to confirm before a --confirm item sends, and can be cancelled", async () => {
		renderCard(item({ confirm: true }));
		await userEvent.click(screen.getByRole("button", { name: /Merge now/ }));
		expect(screen.getByTestId("stand-confirm")).toHaveTextContent("Send “Merge now” to the orchestrator?");
		expect(mocks.post).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(mocks.post).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: /Merge now/ }));
		await userEvent.click(screen.getByRole("button", { name: "Yes, send" }));
		await waitFor(() => expect(mocks.post.mock.calls).toEqual([answerRequest({ kind: "option", option: 0 })]));
	});

	it("drops a pending confirmation when the item changes", async () => {
		const { rerender } = renderCard(item({ confirm: true }));
		await userEvent.click(screen.getByRole("button", { name: /Merge now/ }));
		rerender(item({ confirm: true, updatedAt: "2026-11-30T11:59:00Z", options: [{ label: "Delete it", recommended: false }] }));
		expect(screen.queryByTestId("stand-confirm")).toBeNull();
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("says why an answer was not sent and keeps the buttons", async () => {
		mocks.post.mockResolvedValue({ error: { code: "STAND_ITEM_CHANGED", message: "This item changed; read it again before you answer" } });
		renderCard(item());
		await userEvent.click(screen.getByRole("button", { name: "Wait" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("This item changed");
		expect(screen.getByRole("button", { name: "Wait" })).toBeEnabled();
	});

	it("shows what was answered instead of the buttons", () => {
		renderCard(item({ answer: "Merge now", answeredAt: "2026-11-30T11:58:00Z" }));
		expect(screen.getByTestId("stand-answered")).toHaveTextContent("Answered: Merge now");
		expect(screen.queryByRole("button", { name: "Wait" })).toBeNull();
	});

	it("copies the command and opens a web link without running anything", async () => {
		renderCard(item({ command: "gh auth login", link: "https://github.com/o/r/pull/42" }));
		await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
		expect(mocks.writeText).toHaveBeenCalledWith("gh auth login");
		expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /github\.com/ }));
		expect(mocks.openExternal).toHaveBeenCalledWith("https://github.com/o/r/pull/42");
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("opens an ao:// link inside the app", async () => {
		renderCard(item({ link: "ao://sessions/mer/mer-2" }));
		await userEvent.click(screen.getByRole("button", { name: "Open link" }));
		expect(mocks.openSessionLink).toHaveBeenCalledWith("ao://sessions/mer/mer-2");
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});

	it("offers no Done button on the notify-user question, which wants an answer", () => {
		renderCard(item({ id: "waiting", options: [] }));
		expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
		expect(screen.getByRole("button", { name: "Reply" })).toBeInTheDocument();
	});
});
