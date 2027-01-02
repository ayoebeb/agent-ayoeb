import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());
const requestCard = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", () => ({ apiClient: { POST: post } }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../lib/stand-open", () => ({ requestStandCard: requestCard }));

import { WhereWasIStrip } from "./WhereWasIStrip";

const VISIT = "/api/v1/assistant/projects/{projectId}/visit";
const CLOSE = "/api/v1/assistant/projects/{projectId}/visit/close";
const LINE = "Je was 4 dagen weg. Laatste werk: Nieuwe kassabon. Nu: beantwoord “Kies de doos”.";

beforeEach(() => {
	post.mockReset();
	navigate.mockReset();
	requestCard.mockReset();
});

describe("WhereWasIStrip", () => {
	it("tells the daemon the app came back on its own until the owner touched the page, and shows a waiting line", async () => {
		post.mockResolvedValue({ data: { line: LINE, target: { kind: "card", projectId: "p1", id: "c1" } } });
		render(<WhereWasIStrip projectId="p1" />);
		expect(await screen.findByRole("status")).toHaveTextContent("Je was 4 dagen weg.");
		expect(post).toHaveBeenCalledWith(VISIT, { params: { path: { projectId: "p1" } }, body: { opened: false } });
		// The first click or key in the project is the owner being there: asked again as an opened project.
		window.dispatchEvent(new Event("keydown"));
		await waitFor(() => expect(post).toHaveBeenCalledWith(VISIT, { params: { path: { projectId: "p1" } }, body: { opened: true } }));
	});

	it("counts a project as opened after a click or a key", async () => {
		window.dispatchEvent(new Event("pointerdown"));
		post.mockResolvedValue({ data: {} });
		render(<WhereWasIStrip projectId="p2" />);
		await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
		expect(post).toHaveBeenCalledWith(VISIT, { params: { path: { projectId: "p2" } }, body: { opened: true } });
	});

	it("opens the card the line points at and closes the line", async () => {
		post.mockResolvedValue({ data: { line: LINE, target: { kind: "card", projectId: "p1", id: "c1" } } });
		render(<WhereWasIStrip projectId="p1" />);
		await userEvent.click(await screen.findByRole("button", { name: /Je was 4 dagen weg/ }));
		expect(requestCard).toHaveBeenCalledWith({ hostId: "local", projectId: "p1", id: "c1" });
		expect(post).toHaveBeenCalledWith(CLOSE, { params: { path: { projectId: "p1" } } });
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("opens the chat the line points at when there is no card", async () => {
		post.mockResolvedValue({ data: { line: LINE, target: { kind: "session", projectId: "p1", id: "w1" } } });
		render(<WhereWasIStrip projectId="p1" />);
		await userEvent.click(await screen.findByRole("button", { name: /Je was 4 dagen weg/ }));
		expect(navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "p1", sessionId: "w1" } });
		expect(requestCard).not.toHaveBeenCalled();
	});

	it("closes the line for good when it is hidden", async () => {
		post.mockResolvedValue({ data: { line: LINE } });
		render(<WhereWasIStrip projectId="p1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Hide this line" }));
		expect(screen.queryByRole("status")).toBeNull();
		expect(post).toHaveBeenCalledWith(CLOSE, { params: { path: { projectId: "p1" } } });
	});

	it("shows nothing when there is no line, and nothing when the daemon answers with an error", async () => {
		post.mockResolvedValue({ data: {} });
		const { container, unmount } = render(<WhereWasIStrip projectId="p3" />);
		await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
		expect(container).toBeEmptyDOMElement();
		unmount();
		post.mockResolvedValue({ data: undefined, error: { message: "offline" } });
		const again = render(<WhereWasIStrip projectId="p4" />);
		await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
		expect(again.container).toBeEmptyDOMElement();
	});
});
