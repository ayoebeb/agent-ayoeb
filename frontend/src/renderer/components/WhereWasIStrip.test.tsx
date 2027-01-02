import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", () => ({ apiClient: { POST: post } }));

import { WhereWasIStrip } from "./WhereWasIStrip";

beforeEach(() => post.mockReset());

describe("WhereWasIStrip", () => {
	it("shows the line the daemon gives and hides it when dismissed", async () => {
		post.mockResolvedValue({ data: { line: "Je was 4 dagen weg. Volgende stap: beantwoord “Kies”." } });
		render(<WhereWasIStrip projectId="p1" />);
		expect(await screen.findByRole("status")).toHaveTextContent("Je was 4 dagen weg.");
		expect(post).toHaveBeenCalledWith("/api/v1/assistant/projects/{projectId}/visit", { params: { path: { projectId: "p1" } } });
		await userEvent.click(screen.getByRole("button", { name: "Hide this line" }));
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("shows nothing when there is no line, and nothing when the daemon answers with an error", async () => {
		post.mockResolvedValue({ data: {} });
		const { container, unmount } = render(<WhereWasIStrip projectId="p1" />);
		await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
		expect(container).toBeEmptyDOMElement();
		unmount();
		post.mockResolvedValue({ data: undefined, error: { message: "offline" } });
		const again = render(<WhereWasIStrip projectId="p2" />);
		await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
		expect(again.container).toBeEmptyDOMElement();
	});
});
