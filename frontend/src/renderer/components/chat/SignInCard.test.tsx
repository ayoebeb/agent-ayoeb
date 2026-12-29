import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { BrowserSignInCard } from "../../../shared/browser-signin";
import { SignInCard, SignedInLine } from "./SignInCard";

const PASSWORD = "made-up-Passw0rd!";

function card(overrides: Partial<BrowserSignInCard> = {}): BrowserSignInCard {
	return {
		id: "card-1",
		sessionId: "s1",
		kind: "password",
		origin: "https://login.example.test",
		host: "login.example.test",
		lookalike: false,
		projectName: "Demo project",
		accounts: [],
		account: "",
		canSave: true,
		canAuto: true,
		createdAt: 1,
		...overrides,
	};
}

describe("SignInCard", () => {
	it("shows the full host and asks for account and password", () => {
		render(<SignInCard card={card()} onAnswer={vi.fn()} />);
		expect(screen.getByRole("group", { name: "Sign in to login.example.test" })).toBeVisible();
		expect(screen.getByText("https://login.example.test")).toBeVisible();
		expect(screen.getByPlaceholderText("Account name")).toBeVisible();
		expect(screen.getByPlaceholderText("Password")).toHaveAttribute("type", "password");
		expect(screen.getByRole("checkbox", { name: "Save to Passwords" })).toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Sign in by itself next time in this project" })).not.toBeChecked();
	});

	it("sends the password once, clears it from the page and never keeps it", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.type(screen.getByPlaceholderText("Account name"), "ann");
		await user.type(screen.getByPlaceholderText("Password"), PASSWORD);
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledTimes(1);
		expect(onAnswer).toHaveBeenCalledWith({
			id: "card-1",
			action: "submit",
			account: "ann",
			password: PASSWORD,
			save: true,
			auto: false,
		});
		expect(screen.getByPlaceholderText("Password")).toHaveValue("");
		expect(document.body.innerHTML).not.toContain(PASSWORD);
	});

	it("shows and hides the password with a labelled button", async () => {
		const user = userEvent.setup();
		render(<SignInCard card={card()} onAnswer={vi.fn()} />);
		const field = screen.getByPlaceholderText("Password");
		await user.click(screen.getByRole("button", { name: "Show password" }));
		expect(field).toHaveAttribute("type", "text");
		await user.click(screen.getByRole("button", { name: "Hide password" }));
		expect(field).toHaveAttribute("type", "password");
	});

	it("turns saving and signing in by itself off, with a reason, when storage is not protected", () => {
		render(<SignInCard card={card({ canSave: false, saveUnavailable: "unprotected" })} onAnswer={vi.fn()} />);
		const save = screen.getByRole("checkbox", { name: "Save to Passwords" });
		expect(save).toBeDisabled();
		expect(save).not.toBeChecked();
		expect(screen.getByText(/cannot protect passwords/)).toBeVisible();
		expect(screen.getByRole("checkbox", { name: "Sign in by itself next time in this project" })).toBeDisabled();
	});

	it("does not offer signing in by itself on a site that always asks", () => {
		render(<SignInCard card={card({ canAuto: false })} onAnswer={vi.fn()} />);
		expect(screen.queryByRole("checkbox", { name: "Sign in by itself next time in this project" })).not.toBeInTheDocument();
	});

	it("only allows signing in by itself once saving is on", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("checkbox", { name: "Sign in by itself next time in this project" }));
		await user.click(screen.getByRole("checkbox", { name: "Save to Passwords" }));
		expect(screen.getByRole("checkbox", { name: "Sign in by itself next time in this project" })).toBeDisabled();
		expect(screen.getByRole("checkbox", { name: "Sign in by itself next time in this project" })).not.toBeChecked();
	});

	it("says so and starts empty when the last password was wrong", () => {
		render(<SignInCard card={card({ error: "wrong_password", account: "ann" })} onAnswer={vi.fn()} />);
		expect(screen.getByRole("alert")).toHaveTextContent("That did not work");
		expect(screen.getByPlaceholderText("Password")).toHaveValue("");
		expect(screen.getByPlaceholderText("Account name")).toHaveValue("ann");
	});

	it("marks a lookalike name", () => {
		render(<SignInCard card={card({ host: "xn--exmple-cua.test", lookalike: true })} onAnswer={vi.fn()} />);
		expect(screen.getByRole("note")).toHaveTextContent("can look like another site");
	});

	it("one saved login: one button, no typing", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card({ kind: "saved", accounts: [{ id: "l1", account: "ann" }], account: "ann" })} onAnswer={onAnswer} />);
		expect(screen.queryByPlaceholderText("Password")).not.toBeInTheDocument();
		expect(screen.getByText("ann")).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "submit", loginId: "l1", auto: false });
	});

	it("several saved logins: asks which one", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(
			<SignInCard
				card={card({ kind: "saved", accounts: [{ id: "l1", account: "ann" }, { id: "l2", account: "bob" }], account: "ann" })}
				onAnswer={onAnswer}
			/>,
		);
		expect(screen.getByRole("radiogroup", { name: "Choose an account" })).toBeVisible();
		await user.click(screen.getByRole("radio", { name: "bob" }));
		await user.click(screen.getByRole("checkbox", { name: "Sign in by itself next time in this project" }));
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "submit", loginId: "l2", auto: true });
	});

	it("a one-time code is sent once and cleared", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card({ kind: "code" })} onAnswer={onAnswer} />);
		expect(screen.getByRole("group", { name: "Enter the code for login.example.test" })).toBeVisible();
		expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
		await user.type(screen.getByPlaceholderText("Code"), "424242");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "code", code: "424242" });
		expect(screen.getByPlaceholderText("Code")).toHaveValue("");
	});

	it("passkey, captcha or anything else: open the browser, then Done", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card({ kind: "browser" })} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Open browser" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "open-browser" });
		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "done" });
	});

	it("opens the Browser panel from the page part, and declines with Not now or Escape", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Open login.example.test in the browser" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "open-browser" });
		await user.click(screen.getByRole("button", { name: "Not now" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "decline" });
	});

	it("Escape in the card declines it", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.click(screen.getByPlaceholderText("Account name"));
		await user.keyboard("{Escape}");
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "decline" });
	});

	it("does not submit without an account and a password", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn();
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
		await user.type(screen.getByPlaceholderText("Account name"), "ann");
		expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
		expect(onAnswer).not.toHaveBeenCalled();
	});
});

describe("SignedInLine", () => {
	it("is one small status line that can be dismissed", async () => {
		const user = userEvent.setup();
		const onDismiss = vi.fn();
		render(<SignedInLine host="login.example.test" onDismiss={onDismiss} />);
		expect(screen.getByRole("status")).toHaveTextContent("Signed in to login.example.test");
		await user.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(onDismiss).toHaveBeenCalled();
	});
});
