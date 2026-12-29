import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { BrowserSignInCard } from "../../../shared/browser-signin";
import type { BrowserSignInNotice } from "../../../shared/browser-signin";
import { groupNotices, SignInCard, SignedInGroup } from "./SignInCard";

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

describe("SignInCard keeps working when the card changes", () => {
	it("is answerable again when the same card turns from a password into a code", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.type(screen.getByPlaceholderText("Account name"), "ann");
		await user.type(screen.getByPlaceholderText("Password"), PASSWORD);
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledTimes(1);
		// Same id, new kind: the site now asks for a code.
		rerender(<SignInCard card={card({ kind: "code", code: { phase: "self", canAlways: false } })} onAnswer={onAnswer} />);
		const field = screen.getByPlaceholderText("Code");
		expect(field).toBeEnabled();
		await user.type(field, "424242");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "code", code: "424242" });
	});

	it("is answerable again when the main process left the card open", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.type(screen.getByPlaceholderText("Account name"), "ann");
		await user.type(screen.getByPlaceholderText("Password"), PASSWORD);
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(await screen.findByPlaceholderText("Account name")).toBeEnabled();
		expect(screen.getByRole("button", { name: "Not now" })).toBeEnabled();
	});
});

describe("SignInCard for the sign-in code from email", () => {
	const ask = (overrides: Partial<NonNullable<BrowserSignInCard["code"]>> = {}) =>
		card({ kind: "code", code: { phase: "ask", canAlways: true, ...overrides } });

	it("asks permission and names the site", () => {
		render(<SignInCard card={ask()} onAnswer={vi.fn()} />);
		expect(screen.getByRole("group", { name: "Fill in the sign-in code" })).toBeVisible();
		expect(screen.getByText("Your agent reads the code from your connected email and enters it on login.example.test.")).toBeVisible();
		for (const name of ["Deny", "Allow once", "Always allow for this site", "Type the code myself"]) {
			expect(screen.getByRole("button", { name })).toBeVisible();
		}
		expect(screen.queryByPlaceholderText("Code")).not.toBeInTheDocument();
	});

	it("allows once with Enter and sends nothing else", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={ask()} onAnswer={onAnswer} />);
		expect(screen.getByRole("button", { name: "Allow once" })).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "code-allow" });
	});

	it("allows always only when the owner chooses that button", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={ask()} onAnswer={onAnswer} />);
		expect(onAnswer).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Always allow for this site" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "code-allow", always: true });
	});

	it("never offers always when the site may not have it", () => {
		render(<SignInCard card={ask({ canAlways: false })} onAnswer={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "Always allow for this site" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
	});

	it("denies with Escape", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={ask()} onAnswer={onAnswer} />);
		await user.keyboard("{Escape}");
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "decline" });
	});

	it("denies with the button", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={ask()} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Deny" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "decline" });
	});

	it("lets the owner type the code instead", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={ask()} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Type the code myself" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "code-self" });
	});

	it("waits while the agent reads the email, and still lets the owner type it", () => {
		render(<SignInCard card={card({ kind: "code", code: { phase: "waiting", canAlways: true } })} onAnswer={vi.fn()} />);
		expect(screen.getByText("Waiting for your agent to read the code from your email.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Type the code myself" })).toBeVisible();
	});

	it("falls back to the field and says why", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(<SignInCard card={card({ kind: "code", code: { phase: "self", canAlways: true, fallback: "no_email" } })} onAnswer={onAnswer} />);
		expect(screen.getByText("Your agent cannot read your email. Type the code yourself.")).toBeVisible();
		rerender(<SignInCard card={card({ kind: "code", code: { phase: "self", canAlways: true, fallback: "no_code" } })} onAnswer={onAnswer} />);
		expect(screen.getByText("Your agent found no code in your email. Type the code yourself.")).toBeVisible();
		await user.type(screen.getByPlaceholderText("Code"), "424242");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "code", code: "424242" });
		expect(screen.getByPlaceholderText("Code")).toHaveValue("");
	});

	it("shows a wrong code on the field", () => {
		render(<SignInCard card={card({ kind: "code", error: "wrong_code", code: { phase: "self", canAlways: false } })} onAnswer={vi.fn()} />);
		expect(screen.getByRole("alert")).toHaveTextContent("That code did not work");
	});
});

describe("SignInCard for signing in with a QR code", () => {
	const IMAGE = "data:image/png;base64,AAAA";
	const qrCard = (qr: Partial<NonNullable<BrowserSignInCard["qr"]>> = {}, extra: Partial<BrowserSignInCard> = {}) =>
		card({
			kind: "qr",
			qr: {
				status: "ready",
				image: IMAGE,
				canRefresh: false,
				passwordAvailable: false,
				sensitive: false,
				temporary: false,
				route: "scan",
				codeRoute: false,
				...qr,
			},
			...extra,
		});

	it("shows the exact address, a big white code and the warning", () => {
		render(<SignInCard card={qrCard()} onAnswer={vi.fn()} />);
		expect(screen.getByRole("group", { name: "Sign in to login.example.test with your phone" })).toBeVisible();
		expect(screen.getByText("https://login.example.test")).toBeVisible();
		expect(screen.getByText("Scan this code with your phone.")).toBeVisible();
		expect(screen.getByText("Only scan if you asked for this. Check in the app that it says sign in, not pay.")).toBeVisible();
		const image = screen.getByRole("img", { name: "QR code shown by login.example.test" });
		expect(image).toHaveAttribute("src", IMAGE);
		// 17rem is 272 px, above the 240 px a scanner needs, on a white box in every theme.
		const box = screen.getByTestId("sign-in-qr");
		expect(box.className).toContain("w-[17rem]");
		expect(box.className).toContain("bg-white");
		expect(screen.getByRole("button", { name: "Open browser" })).toBeVisible();
		expect(screen.getByRole("button", { name: "Not now" })).toBeVisible();
		expect(screen.queryByRole("button", { name: "New code" })).not.toBeInTheDocument();
	});

	it("shows no picture while the code is being refreshed", () => {
		render(<SignInCard card={qrCard({ status: "refreshing", image: undefined })} onAnswer={vi.fn()} />);
		expect(screen.queryByRole("img")).not.toBeInTheDocument();
		expect(screen.getAllByText("Code is being refreshed…").length).toBeGreaterThan(0);
	});

	it("does not draw an old picture when the status is not ready", () => {
		render(<SignInCard card={qrCard({ status: "refreshing", image: IMAGE })} onAnswer={vi.fn()} />);
		expect(screen.queryByRole("img")).not.toBeInTheDocument();
	});

	it("keeps the card while the phone confirms, and shows the number the page shows", () => {
		render(<SignInCard card={qrCard({ status: "confirm", image: undefined, pageCode: "47" })} onAnswer={vi.fn()} />);
		expect(screen.getAllByText("Finish on your phone. This card closes by itself.").length).toBeGreaterThan(0);
		expect(screen.getByText("47")).toBeVisible();
		expect(screen.queryByRole("img")).not.toBeInTheDocument();
	});

	it("presses the page's own button for a new code", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={qrCard({ canRefresh: true })} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "New code" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "qr-refresh" });
	});

	it("opens the browser and declines with the buttons and Escape", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={qrCard()} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Open browser" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "open-browser" });
		await user.click(screen.getByRole("button", { name: "Not now" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "decline" });
		await user.keyboard("{Escape}");
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "decline" });
	});

	it("switches to a password when the page has both, and the other way round", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(<SignInCard card={qrCard({ passwordAvailable: true })} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Use a password" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "use-password" });
		rerender(<SignInCard card={card({ qrAvailable: true })} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Use a QR code" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "use-qr" });
	});

	it("does not offer a QR code on a password card unless the page has one", () => {
		render(<SignInCard card={card()} onAnswer={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "Use a QR code" })).not.toBeInTheDocument();
	});

	it("warns on a bank or payment site", () => {
		render(<SignInCard card={qrCard({ sensitive: true })} onAnswer={vi.fn()} />);
		expect(screen.getByText(/This is a bank or payment site/)).toBeVisible();
	});

	it("does not warn about a bank on an ordinary site", () => {
		render(<SignInCard card={qrCard()} onAnswer={vi.fn()} />);
		expect(screen.queryByText(/This is a bank or payment site/)).not.toBeInTheDocument();
	});

	it("says plainly that a Temporary profile forgets the sign-in, and offers a profile", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={qrCard({ temporary: true })} onAnswer={onAnswer} />);
		expect(screen.getByText("This sign-in is forgotten when this chat closes, because this tab uses the Temporary profile.")).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Choose a profile" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "choose-profile" });
	});

	it("is silent about profiles when the tab has a named profile", () => {
		render(<SignInCard card={qrCard()} onAnswer={vi.fn()} />);
		expect(screen.queryByText(/Temporary profile/)).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Choose a profile" })).not.toBeInTheDocument();
	});

	it("offers a code instead only when the site has that route, and goes back to the picture", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(<SignInCard card={qrCard()} onAnswer={onAnswer} />);
		expect(screen.queryByRole("button", { name: "Use a code instead" })).not.toBeInTheDocument();
		rerender(<SignInCard card={qrCard({ codeRoute: true })} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Use a code instead" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "qr-use-code" });
		rerender(<SignInCard card={qrCard({ codeRoute: true, route: "phone", image: undefined })} onAnswer={onAnswer} />);
		await user.click(screen.getByRole("button", { name: "Show the QR code instead" }));
		expect(onAnswer).toHaveBeenLastCalledWith({ id: "card-1", action: "qr-scan" });
	});

	it("asks for the phone number, sends it once and clears it from the page", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		render(<SignInCard card={qrCard({ route: "phone", codeRoute: true, image: undefined })} onAnswer={onAnswer} />);
		expect(screen.queryByRole("img")).not.toBeInTheDocument();
		const field = screen.getByPlaceholderText("Phone number");
		expect(field).toHaveAttribute("type", "tel");
		expect(field).toHaveAttribute("autocomplete", "off");
		await user.type(field, "+31 6 1234 5678");
		await user.click(screen.getByRole("button", { name: "Get code" }));
		expect(onAnswer).toHaveBeenCalledWith({ id: "card-1", action: "qr-phone", phone: "+31 6 1234 5678" });
		expect(screen.getByPlaceholderText("Phone number")).toHaveValue("");
		expect(document.body.innerHTML).not.toContain("+31 6 1234 5678");
	});

	it("shows that the phone route is working and takes no second number", () => {
		render(<SignInCard card={qrCard({ route: "phone", codeRoute: true, image: undefined, phoneWorking: true })} onAnswer={vi.fn()} />);
		expect(screen.getByPlaceholderText("Phone number")).toBeDisabled();
		expect(screen.getByRole("button", { name: "Get code" })).toBeDisabled();
		expect(screen.getByRole("status")).toHaveTextContent("Getting your code from the page…");
		// "Not now" stays possible.
		expect(screen.getByRole("button", { name: "Not now" })).toBeEnabled();
	});

	it("does not send an empty phone number", () => {
		render(<SignInCard card={qrCard({ route: "phone", codeRoute: true, image: undefined })} onAnswer={vi.fn()} />);
		expect(screen.getByRole("button", { name: "Get code" })).toBeDisabled();
	});

	it("shows the 8-character code large and copies it", async () => {
		const user = userEvent.setup();
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		render(<SignInCard card={qrCard({ route: "code", codeRoute: true, image: undefined, pairingCode: "ABCD-1234" })} onAnswer={vi.fn()} />);
		const code = screen.getByTestId("sign-in-pairing-code");
		expect(code).toHaveTextContent("ABCD-1234");
		expect(code.className).toContain("text-");
		await user.click(screen.getByRole("button", { name: "Copy code" }));
		expect(writeText).toHaveBeenCalledWith("ABCD-1234");
		expect(await screen.findByRole("button", { name: "Copied" })).toBeVisible();
	});

	it("falls back to the browser when the phone route did not work", () => {
		render(<SignInCard card={qrCard({ route: "scan", routeError: "failed" })} onAnswer={vi.fn()} />);
		expect(screen.getByRole("alert")).toHaveTextContent("That did not work. Open the browser");
		expect(screen.getByRole("button", { name: "Open browser" })).toBeVisible();
	});

	it("moves focus to the heading so a screen reader hears the card", () => {
		render(<SignInCard card={qrCard()} onAnswer={vi.fn()} />);
		expect(screen.getByRole("heading", { name: /Sign in to login.example.test with your phone/ })).toHaveFocus();
	});
});

const notice = (kind: BrowserSignInNotice["kind"], extra: Partial<BrowserSignInNotice> = {}): BrowserSignInNotice => ({
	id: `n-${kind}-${Math.random()}`,
	sessionId: "s1",
	host: "login.example.test",
	at: 1,
	kind,
	...extra,
});

describe("SignInCard when the answer is not taken", () => {
	it("keeps the card usable, shows a short line, and keeps no password for a retry", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
		render(<SignInCard card={card()} onAnswer={onAnswer} />);
		await user.type(screen.getByPlaceholderText("Account name"), "ann");
		await user.type(screen.getByPlaceholderText("Password"), PASSWORD);
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Click in the Ayo window and try again.");
		expect(screen.getByPlaceholderText("Password")).toHaveValue("");
		expect(screen.getByPlaceholderText("Password")).toBeEnabled();
		expect(screen.getByRole("button", { name: "Not now" })).toBeEnabled();
		await user.type(screen.getByPlaceholderText("Password"), PASSWORD);
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(onAnswer).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	});

	it("says it for a code permission too", async () => {
		const user = userEvent.setup();
		render(<SignInCard card={card({ kind: "code", code: { phase: "ask", canAlways: false } })} onAnswer={vi.fn().mockResolvedValue(false)} />);
		await user.click(screen.getByRole("button", { name: "Allow once" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Click in the Ayo window and try again.");
		expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
	});
});

describe("SignedInGroup", () => {
	it("says what Ayo did on one site, in order, with one Dismiss", async () => {
		const user = userEvent.setup();
		const onDismiss = vi.fn();
		render(<SignedInGroup notices={[notice("details_sent"), notice("code_entered")]} onOpen={vi.fn()} onDismiss={onDismiss} />);
		const status = screen.getByRole("status");
		expect(status).toHaveTextContent("Sign-in details sent to login.example.test");
		expect(status).toHaveTextContent("Code entered on login.example.test");
		expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1);
		await user.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(onDismiss).toHaveBeenCalledTimes(1);
	});

	it("shows a small page card that opens the Browser panel", async () => {
		const user = userEvent.setup();
		const onOpen = vi.fn();
		render(
			<SignedInGroup
				notices={[notice("details_sent"), notice("code_entered", { preview: { title: "Welcome home", image: "data:image/jpeg;base64,AAAA" } })]}
				onOpen={onOpen}
				onDismiss={vi.fn()}
			/>,
		);
		expect(screen.getByText("Welcome home")).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Open the page “Welcome home” in the browser" }));
		expect(onOpen).toHaveBeenCalled();
	});

	it("shows no page card when there is no picture", () => {
		render(<SignedInGroup notices={[notice("code_entered")]} onOpen={vi.fn()} onDismiss={vi.fn()} />);
		expect(screen.queryByTestId("sign-in-preview")).not.toBeInTheDocument();
	});

	it("is one small status line when Ayo signed in on its own", () => {
		render(<SignedInGroup notices={[notice("signed_in")]} onDismiss={vi.fn()} />);
		expect(screen.getByRole("status")).toHaveTextContent("Signed in to login.example.test");
	});

	it("groups notices by site", () => {
		const groups = groupNotices([notice("details_sent"), notice("signed_in", { host: "other.example.test" }), notice("code_entered")]);
		expect(groups.map((group) => group.map((item) => item.kind))).toEqual([["details_sent", "code_entered"], ["signed_in"]]);
	});
});
