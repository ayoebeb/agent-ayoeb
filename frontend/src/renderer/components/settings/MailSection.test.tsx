import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn(), post: vi.fn() }));
const bridge = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, PUT: apiMocks.put, PATCH: apiMocks.patch, DELETE: apiMocks.del, POST: apiMocks.post },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { openExternal: bridge.openExternal } } }));

import { MailSection } from "./MailSection";

function state(over: Record<string, unknown> = {}) {
	return {
		secureStorage: true,
		clientConfigured: false,
		notifySender: true,
		understandMail: false,
		understandAvailable: true,
		accounts: [],
		keptCount: 0,
		...over,
	};
}

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<MailSection />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const mock of Object.values(apiMocks)) mock.mockReset();
	bridge.openExternal.mockReset().mockResolvedValue(undefined);
	apiMocks.get.mockResolvedValue({ data: state() });
});

describe("MailSection", () => {
	it("shows numbered setup steps, each with one link to the right Google page", async () => {
		renderSection();
		expect(await screen.findByText(/Step 1: Make a Google project/)).toBeTruthy();
		expect(screen.getByText(/Step 4: Publish the app/)).toBeTruthy();
		expect(screen.getByText(/Step 5: Make a client/)).toBeTruthy();
		expect(screen.getByText(/Step 6: Paste the client here/)).toBeTruthy();
		// Publishing is its own step, with its own page, and the project check is on the Google steps.
		await userEvent.click(screen.getByRole("button", { name: "Open Audience" }));
		expect(bridge.openExternal).toHaveBeenCalledWith("https://console.cloud.google.com/auth/audience");
		expect(screen.getAllByText(/Check that your new project is chosen at the top of the page/).length).toBe(4);
		await userEvent.click(screen.getByRole("button", { name: "Open Gmail API" }));
		expect(bridge.openExternal).toHaveBeenCalledWith("https://console.cloud.google.com/apis/library/gmail.googleapis.com");
		// The 7-day warning for a project that stays in Testing is on the page.
		expect(screen.getAllByText(/7 days/).length).toBeGreaterThan(0);
	});

	it("checks what was pasted at once and shows the daemon's words; save stays off until it looks right", async () => {
		apiMocks.post.mockResolvedValue({ data: { problems: [{ field: "client_id", text: "Een client-ID eindigt op .apps.googleusercontent.com." }] } });
		renderSection();
		const id = await screen.findByLabelText("Client ID");
		fireEvent.change(id, { target: { value: "abc" } });
		expect(await screen.findByText(/eindigt op \.apps\.googleusercontent\.com/)).toBeTruthy();
		expect((screen.getByRole("button", { name: "Check with Google and save" }) as HTMLButtonElement).disabled).toBe(true);
		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/mail/client/check", { body: { clientId: "abc", clientSecret: "" } });

		apiMocks.post.mockResolvedValue({ data: { problems: [] } });
		fireEvent.change(id, { target: { value: "1234567890-abcdefgh.apps.googleusercontent.com" } });
		fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "GOCSPX-abcdefghijklmnop" } });
		await waitFor(() =>
			expect((screen.getByRole("button", { name: "Check with Google and save" }) as HTMLButtonElement).disabled).toBe(false),
		);
		apiMocks.put.mockResolvedValue({ data: {} });
		await userEvent.click(screen.getByRole("button", { name: "Check with Google and save" }));
		await waitFor(() =>
			expect(apiMocks.put).toHaveBeenCalledWith("/api/v1/mail/client", {
				body: { clientId: "1234567890-abcdefgh.apps.googleusercontent.com", clientSecret: "GOCSPX-abcdefghijklmnop" },
			}),
		);
	});

	it("shows Google's refusal of a wrong pair in plain words", async () => {
		apiMocks.post.mockResolvedValue({ data: { problems: [] } });
		apiMocks.put.mockResolvedValue({ error: { message: "Google kent deze combinatie van ID en geheim niet." } });
		renderSection();
		fireEvent.change(await screen.findByLabelText("Client ID"), { target: { value: "1234567890-abcdefgh.apps.googleusercontent.com" } });
		fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "GOCSPX-abcdefghijklmnop" } });
		const save = await screen.findByRole("button", { name: "Check with Google and save" });
		await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
		await userEvent.click(save);
		expect(await screen.findByText(/Google kent deze combinatie/)).toBeTruthy();
	});

	it("signs in through the browser and re-reads the mailboxes when it is done", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			apiMocks.get.mockImplementation(async (path: string) => {
				if (path === "/api/v1/mail") return { data: state({ clientConfigured: true }) };
				return { data: { state: "done", email: "me@example.org" } };
			});
			apiMocks.post.mockResolvedValue({ data: { id: "s1", url: "https://accounts.example.org/auth" } });
			renderSection();
			await userEvent.click(await screen.findByRole("button", { name: "Sign in" }));
			await waitFor(() => expect(bridge.openExternal).toHaveBeenCalledWith("https://accounts.example.org/auth"));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2100);
			});
			expect(await screen.findByText("Connected: me@example.org")).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});

	it("lists mailboxes, flags a dead sign-in, and toggles the sender name", async () => {
		apiMocks.get.mockResolvedValue({
			data: state({
				clientConfigured: true,
				accounts: [
					{ id: "a1", email: "one@example.org", status: "ok", checkedAt: "2027-01-02T08:00:00Z" },
					{ id: "a2", email: "two@example.org", status: "needs_signin", checkedAt: "2027-01-02T08:00:00Z" },
				],
			}),
		});
		apiMocks.patch.mockResolvedValue({ data: {} });
		apiMocks.del.mockResolvedValue({ data: {} });
		renderSection();
		expect(await screen.findByText("one@example.org")).toBeTruthy();
		expect(screen.getByText(/no longer valid/)).toBeTruthy();
		expect(screen.getByText("Add another mailbox")).toBeTruthy();
		await userEvent.click(screen.getByRole("switch", { name: "Show the sender's name in the notice" }));
		expect(apiMocks.patch).toHaveBeenCalledWith("/api/v1/mail", { body: { notifySender: false } });
		const understand = screen.getByRole("switch", { name: "Laat je assistent je mail begrijpen" });
		expect(understand.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText(/Codes en mail van banken gaan nooit mee/)).toBeTruthy();
		await userEvent.click(understand);
		expect(apiMocks.patch).toHaveBeenCalledWith("/api/v1/mail", { body: { understandMail: true } });
		await userEvent.click(screen.getAllByRole("button", { name: "Sign out" })[0]);
		expect(apiMocks.del).toHaveBeenCalledWith("/api/v1/mail/accounts/{accountId}", { params: { path: { accountId: "a1" } } });
	});

	it("says in words when a mailbox was last read", async () => {
		const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
		apiMocks.get.mockResolvedValue({
			data: state({
				clientConfigured: true,
				accounts: [
					{ id: "a1", email: "one@example.org", status: "ok", checkedAt: ago(20_000) },
					{ id: "a2", email: "two@example.org", status: "ok", checkedAt: ago(5 * 60_000) },
					{ id: "a3", email: "three@example.org", status: "ok", checkedAt: "0001-01-01T00:00:00Z" },
				],
			}),
		});
		renderSection();
		expect(await screen.findByText(/Just checked/)).toBeTruthy();
		expect(screen.getByText(/Last checked 5 minutes ago/)).toBeTruthy();
		expect(screen.getByText(/Not checked yet/)).toBeTruthy();
	});

	it("wipes only after a second press", async () => {
		apiMocks.get.mockResolvedValue({ data: state({ clientConfigured: true }) });
		apiMocks.del.mockResolvedValue({ data: {} });
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Mail off and delete" }));
		expect(apiMocks.del).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Yes, delete it all" }));
		expect(apiMocks.del).toHaveBeenCalledWith("/api/v1/mail");
	});

	it("says mail stays off when the system cannot keep the sign-in safely, and offers no setup", async () => {
		apiMocks.get.mockResolvedValue({ data: state({ secureStorage: false }) });
		renderSection();
		expect(await screen.findByText(/cannot keep the sign-in safely/)).toBeTruthy();
		expect(screen.queryByLabelText("Client ID")).toBeNull();
	});

	it("is hidden on a daemon without mail", async () => {
		apiMocks.get.mockResolvedValue({ error: { message: "not found" } });
		const { container } = renderSection();
		await waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
		expect(container.textContent).toBe("");
	});
});
