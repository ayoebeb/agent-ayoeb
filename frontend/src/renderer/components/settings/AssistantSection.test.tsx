import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn(), post: vi.fn() }));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, PUT: apiMocks.put, PATCH: apiMocks.patch, DELETE: apiMocks.del, POST: apiMocks.post },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));

import { AssistantSection } from "./AssistantSection";

function state(over: Record<string, unknown> = {}) {
	return {
		enabled: false,
		memoryFolder: "",
		model: "claude-sonnet-5-5",
		effort: "medium",
		dailyRunCap: 12,
		running: false,
		notes: [{ id: "n1", text: "Prefers short answers", createdAt: "2027-01-01T08:00:00Z" }],
		use: { day: "2027-01-01", automatic: 2, cap: 12, owner: 1, nearLimit: false },
		...over,
	};
}

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AssistantSection />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const mock of Object.values(apiMocks)) mock.mockReset();
	apiMocks.get.mockResolvedValue({ data: state(), error: undefined });
	apiMocks.put.mockResolvedValue({ data: state({ enabled: true }), error: undefined });
	apiMocks.patch.mockResolvedValue({ data: undefined, error: undefined });
	apiMocks.del.mockResolvedValue({ data: undefined, error: undefined });
	apiMocks.post.mockResolvedValue({ data: { repeated: false }, error: undefined });
});

describe("AssistantSection", () => {
	it("renders nothing while the daemon does not answer", async () => {
		apiMocks.get.mockResolvedValue({ data: undefined, error: { message: "not implemented" } });
		const { container } = renderSection();
		await waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	it("turns the assistant on with the one switch", async () => {
		renderSection();
		const toggle = await screen.findByRole("switch", { name: "Personal assistant" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		await waitFor(() => expect(apiMocks.put).toHaveBeenCalledWith("/api/v1/assistant", { body: { enabled: true } }));
	});

	it("shows the use of today, and the near-limit notice when the plan is nearly full", async () => {
		const { unmount } = renderSection();
		expect(await screen.findByText("2 of 12 runs on its own, 1 on your request.")).toBeInTheDocument();
		unmount();
		apiMocks.get.mockResolvedValue({ data: state({ use: { day: "2027-01-01", automatic: 2, cap: 12, owner: 1, nearLimit: true } }), error: undefined });
		renderSection();
		expect(await screen.findByText("Your plan limit is nearly reached: it only does what is urgent.")).toBeInTheDocument();
	});

	it("saves the memory folder when the field is left, and not when it did not change", async () => {
		renderSection();
		const field = await screen.findByRole("textbox", { name: "Memory folder" });
		await userEvent.click(field);
		await userEvent.tab();
		expect(apiMocks.put).not.toHaveBeenCalled();
		await userEvent.type(field, "notes");
		await userEvent.tab();
		await waitFor(() => expect(apiMocks.put).toHaveBeenCalledWith("/api/v1/assistant", { body: { memoryFolder: "notes" } }));
	});

	it("lets the owner correct and forget what it remembers", async () => {
		renderSection();
		await screen.findByText("Prefers short answers");
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		const box = screen.getByRole("textbox", { name: "Remembered line" });
		await userEvent.clear(box);
		await userEvent.type(box, "Prefers long answers");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(apiMocks.patch).toHaveBeenCalledWith("/api/v1/assistant/notes/{noteId}", {
				params: { path: { noteId: "n1" } },
				body: { text: "Prefers long answers" },
			}),
		);
		await userEvent.click(screen.getByRole("button", { name: "Forget" }));
		await waitFor(() =>
			expect(apiMocks.del).toHaveBeenCalledWith("/api/v1/assistant/notes/{noteId}", { params: { path: { noteId: "n1" } } }),
		);
	});

	it("asks twice before forgetting everything", async () => {
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Forget everything" }));
		expect(apiMocks.del).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Yes, forget everything" }));
		await waitFor(() => expect(apiMocks.del).toHaveBeenCalledWith("/api/v1/assistant/notes"));
	});

	it("has no hand-over field while the assistant is off", async () => {
		renderSection();
		await screen.findByText("Personal assistant");
		expect(screen.queryByLabelText("Hand something over")).not.toBeInTheDocument();
	});

	it("hands a line over as the desktop and empties the field once it arrived", async () => {
		apiMocks.get.mockResolvedValue({ data: state({ enabled: true, running: true }), error: undefined });
		renderSection();
		const field = await screen.findByLabelText("Hand something over");
		await userEvent.type(field, "Call the plumber");
		await userEvent.click(screen.getByRole("button", { name: "Hand over" }));
		await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1));
		const [path, options] = apiMocks.post.mock.calls[0];
		expect(path).toBe("/api/v1/assistant/capture");
		expect(options.body).toMatchObject({ source: "desktop", text: "Call the plumber" });
		expect(options.body.id).toMatch(/^pc-/);
		await waitFor(() => expect(field).toHaveValue(""));
		expect(await screen.findByText("Handed over to your assistant.")).toBeInTheDocument();
	});

	it("keeps the line and reuses the same id when the hand-over fails", async () => {
		apiMocks.get.mockResolvedValue({ data: state({ enabled: true, running: true }), error: undefined });
		apiMocks.post.mockResolvedValueOnce({ data: undefined, error: { message: "The assistant is off" } });
		renderSection();
		const field = await screen.findByLabelText("Hand something over");
		await userEvent.type(field, "Keep this");
		await userEvent.click(screen.getByRole("button", { name: "Hand over" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The assistant is off");
		expect(field).toHaveValue("Keep this");
		await userEvent.click(screen.getByRole("button", { name: "Hand over" }));
		await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(2));
		expect(apiMocks.post.mock.calls[1][1].body.id).toBe(apiMocks.post.mock.calls[0][1].body.id);
	});

	it("uses a new id when the line is edited after a failed hand-over", async () => {
		apiMocks.get.mockResolvedValue({ data: state({ enabled: true, running: true }), error: undefined });
		apiMocks.post.mockResolvedValueOnce({ data: undefined, error: { message: "The assistant is off" } });
		renderSection();
		const field = await screen.findByLabelText("Hand something over");
		await userEvent.type(field, "First version");
		await userEvent.click(screen.getByRole("button", { name: "Hand over" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The assistant is off");
		await userEvent.type(field, " and more");
		await userEvent.click(screen.getByRole("button", { name: "Hand over" }));
		await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(2));
		expect(apiMocks.post.mock.calls[1][1].body.text).toBe("First version and more");
		expect(apiMocks.post.mock.calls[1][1].body.id).not.toBe(apiMocks.post.mock.calls[0][1].body.id);
	});

	it("sends nothing when the field is empty", async () => {
		apiMocks.get.mockResolvedValue({ data: state({ enabled: true, running: true }), error: undefined });
		renderSection();
		await screen.findByLabelText("Hand something over");
		expect(screen.getByRole("button", { name: "Hand over" })).toBeDisabled();
		expect(apiMocks.post).not.toHaveBeenCalled();
	});
});
