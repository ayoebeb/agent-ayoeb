// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../lib/api-client", () => ({ apiClient: { GET: apiMocks.get } }));

import { UnderstoodMailSummary, useMailRows } from "./UnderstoodMailSummary";

function Card() {
	const rows = useMailRows(true);
	return <UnderstoodMailSummary {...rows} />;
}

function renderIt() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<Card />
		</QueryClientProvider>,
	);
}

const mail = (sender: string, category: string, summary: string | undefined, minute: number) => ({
	sender, category, text: `${sender}: ${category}`, ...(summary ? { summary } : {}), receivedAt: `2027-01-05T09:${String(minute).padStart(2, "0")}:00Z`,
});

beforeEach(() => apiMocks.get.mockReset());
afterEach(cleanup);

describe("UnderstoodMailSummary", () => {
	it("shows one row per mail that asks, is to be paid or has a date, sender bold and the summary under it", async () => {
		apiMocks.get.mockResolvedValue({
			data: {
				mails: [
					mail("Karin Jansen", "ask", "Karin wil de offerte voor vrijdag.", 9),
					mail("Tandarts", "date", "Afspraak op dinsdag.", 8),
					mail("Piet", "info", "Alleen de nieuwsbrief.", 7),
					mail("Catering", "delivery", "Bestelling komt maandag.", 6),
					mail("Zonder", "ask", undefined, 5),
				],
			},
		});
		renderIt();
		expect(await screen.findByText(/Karin wil de offerte voor vrijdag/)).toBeTruthy();
		expect(screen.getByText("Karin Jansen").className).toContain("font-semibold");
		expect(screen.getByText(/Afspraak op dinsdag/)).toBeTruthy();
		expect(screen.getByText("Samenvatting door Claude gemaakt")).toBeTruthy();
		expect(screen.queryByText(/Piet/)).toBeNull();
		expect(screen.queryByText(/Catering/)).toBeNull();
		expect(screen.queryByText(/Zonder/)).toBeNull();
		expect(apiMocks.get).toHaveBeenCalledWith("/api/v1/mail/understood");
	});

	it("shows at most 5 rows and says how many more there are", async () => {
		apiMocks.get.mockResolvedValue({ data: { mails: Array.from({ length: 8 }, (_, i) => mail(`Afzender ${i + 1}`, "pay", `Betaal ${i + 1}`, 30 - i)) } });
		renderIt();
		expect(await screen.findByText("Betaal 5")).toBeTruthy();
		expect(screen.queryByText("Betaal 6")).toBeNull();
		expect(screen.getByText("en nog 3 andere")).toBeTruthy();
	});

	it("shows nothing when there is no summary", async () => {
		apiMocks.get.mockResolvedValue({ data: { mails: [] } });
		const { container } = renderIt();
		await vi.waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
		expect(container.querySelector('[data-testid="understood-mail-summary"]')).toBeNull();
	});
});
