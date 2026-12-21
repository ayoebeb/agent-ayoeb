import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderView, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionPerson } from "../lib/session-people";
import { SessionPeopleStack } from "./SessionPeople";

function render(ui: React.ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return renderView(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const person = (userId: string, name: string, state: SessionPerson["state"], present = true): SessionPerson => ({ userId, name, present, state });

describe("SessionPeopleStack", () => {
	it("shows at most two circles, the writer first and ringed, and folds the rest into +N", () => {
		const { container } = render(
			<SessionPeopleStack people={[
				person("a", "Vaibhaav Tiwari", "idle"),
				person("b", "Vaanya Gupta", "working"),
				person("c", "Carol", "idle"),
				person("d", "Dan", "waiting"),
			]} />,
		);
		const circles = [...container.querySelectorAll("[data-session-people] > span")].map((circle) => circle.textContent);
		expect(circles).toEqual(["VG", "D", "+2"]);
		expect(container.querySelector("[data-person-state=working]")?.className).toContain("ring-status-working");
	});

	it("shows sign-in photos and falls back to initials when missing or broken", () => {
		const writer = { ...person("a", "Ada Lovelace", "working"), avatarUrl: "https://lh3.googleusercontent.com/ada" };
		const { container, rerender } = render(<SessionPeopleStack people={[writer, person("b", "Bob", "idle")]} />);
		const photo = container.querySelector("img")!;
		expect(photo.getAttribute("src")).toBe(writer.avatarUrl);
		expect(photo.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(container.querySelector("[data-person-state=working]")?.className).toContain("ring-status-working");
		expect(container.querySelector("[data-person-state=idle]")?.textContent).toBe("B");
		fireEvent.error(photo);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("[data-person-state=working]")?.textContent).toBe("AL");
		rerender(<SessionPeopleStack people={[{ ...writer, avatarUrl: "https://lh3.googleusercontent.com/updated" }]} />);
		expect(container.querySelector("img")?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/updated");
	});

	it("lists everyone and what they are doing on hover", async () => {
		render(<SessionPeopleStack people={[person("me", "Mohak", "idle"), person("b", "Bob", "working"), person("c", "Carol", "waiting")]} me="me" />);
		fireEvent.focus(screen.getByRole("group"));
		await waitFor(() => expect(document.querySelector("[data-session-people-list]")).not.toBeNull());
		const rows = [...document.querySelectorAll("[data-session-people-list] li")].map((row) => row.textContent);
		expect(rows).toEqual(["Bobworking", "Carolin line", "Mohak (you)idle"]);
	});
});
