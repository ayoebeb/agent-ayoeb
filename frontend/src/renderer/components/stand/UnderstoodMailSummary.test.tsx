// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../lib/api-client", () => ({ apiClient: { GET: apiMocks.get } }));

import { UnderstoodMailSummary } from "./UnderstoodMailSummary";

function renderIt() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<UnderstoodMailSummary />
		</QueryClientProvider>,
	);
}

beforeEach(() => apiMocks.get.mockReset());
afterEach(cleanup);

describe("UnderstoodMailSummary", () => {
	it("shows the model's line marked as a summary, only for mails that have one", async () => {
		apiMocks.get.mockResolvedValue({
			data: {
				mails: [
					{ sender: "Karin Jansen", category: "ask", text: "Karin Jansen vraagt iets van je", summary: "Karin wil de offerte voor vrijdag.", receivedAt: "2027-01-05T09:00:00Z" },
					{ sender: "Piet", category: "info", text: "Piet: alleen informatie", receivedAt: "2027-01-05T08:00:00Z" },
				],
			},
		});
		renderIt();
		expect(await screen.findByText(/Karin wil de offerte voor vrijdag/)).toBeTruthy();
		expect(screen.getByText("Samenvatting van de mail, door Claude gemaakt")).toBeTruthy();
		expect(screen.queryByText(/Piet/)).toBeNull();
		expect(apiMocks.get).toHaveBeenCalledWith("/api/v1/mail/understood");
	});

	it("shows nothing when there is no summary", async () => {
		apiMocks.get.mockResolvedValue({ data: { mails: [] } });
		const { container } = renderIt();
		await vi.waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
		expect(container.querySelector('[data-testid="understood-mail-summary"]')).toBeNull();
	});
});
