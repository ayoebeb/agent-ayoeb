import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, PATCH: apiMocks.patch },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));

import { AssistantMorningRows } from "./AssistantMorningRow";

function renderRows() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AssistantMorningRows />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	apiMocks.get.mockReset();
	apiMocks.patch.mockReset();
	apiMocks.patch.mockResolvedValue({ data: undefined, error: undefined });
});

describe("AssistantMorningRows", () => {
	it("says in plain words that 'Minder hiervan' made it rarer, and puts it back on request", async () => {
		apiMocks.get.mockResolvedValue({ data: { time: "08:00", level: "every_other_day" }, error: undefined });
		renderRows();
		expect(await screen.findByText(/because you pressed .Minder hiervan./)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /How often/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Every morning" }));
		await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledWith("/api/v1/assistant/morning", { body: { level: "daily" } }));
	});

	it("saves a new time when the field is left, and an empty time turns the card off", async () => {
		apiMocks.get.mockResolvedValue({ data: { time: "08:00", level: "daily" }, error: undefined });
		renderRows();
		const field = await screen.findByLabelText("Morning card");
		await userEvent.clear(field);
		await userEvent.tab();
		await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledWith("/api/v1/assistant/morning", { body: { time: "" } }));
	});

	it("shows nothing while the daemon does not answer", async () => {
		apiMocks.get.mockResolvedValue({ data: undefined, error: { message: "not implemented" } });
		const { container } = renderRows();
		await waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});
});
