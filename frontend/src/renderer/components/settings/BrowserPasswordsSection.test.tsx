import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSignInStorageStatus } from "../../../shared/browser-signin";
import { aoBridge } from "../../lib/bridge";
import { BrowserPasswordsSection } from "./BrowserPasswordsSection";

const login = {
	id: "l1",
	origin: "https://login.example.test",
	host: "login.example.test",
	lookalike: false,
	account: "ann",
	autoProjects: [{ id: "p1", name: "Demo project" }],
	updatedAt: 1,
};

function mockBridge(status: BrowserSignInStorageStatus) {
	const signIn = aoBridge.browser!.signIn!;
	const state = { current: status };
	vi.spyOn(signIn, "listLogins").mockImplementation(async () => state.current);
	const updateLogin = vi.spyOn(signIn, "updateLogin").mockImplementation(async (change) => {
		state.current = {
			...state.current,
			logins: state.current.logins.map((entry) =>
				entry.id === change.id
					? {
							...entry,
							account: change.account ?? entry.account,
							autoProjects: entry.autoProjects.filter((project) => !(change.removeAutoProjectIds ?? []).includes(project.id)),
						}
					: entry,
			),
		};
		return state.current;
	});
	const removeLogin = vi.spyOn(signIn, "removeLogin").mockImplementation(async (id) => {
		state.current = { ...state.current, logins: state.current.logins.filter((entry) => entry.id !== id) };
		return state.current;
	});
	const removeCodePermission = vi.spyOn(signIn, "removeCodePermission").mockImplementation(async (input) => {
		state.current = {
			...state.current,
			codePermissions: state.current.codePermissions.filter((entry) => !(entry.origin === input.origin && entry.projectId === input.projectId)),
		};
		return state.current;
	});
	return { updateLogin, removeLogin, removeCodePermission };
}

describe("BrowserPasswordsSection", () => {
	beforeEach(() => vi.restoreAllMocks());

	it("lists site and account and never offers to show a password", async () => {
		mockBridge({ protected: true, logins: [login], codePermissions: [] });
		render(<BrowserPasswordsSection />);
		expect(await screen.findByText("login.example.test")).toBeVisible();
		expect(screen.getByText("ann")).toBeVisible();
		expect(screen.getByText("Demo project")).toBeVisible();
		expect(screen.queryByRole("button", { name: /show/i })).not.toBeInTheDocument();
	});

	it("says so when nothing can be saved on this computer", async () => {
		mockBridge({ protected: false, logins: [], codePermissions: [] });
		render(<BrowserPasswordsSection />);
		expect(await screen.findByText(/cannot protect saved passwords/)).toBeVisible();
	});

	it("switches 'signs in by itself' off for one project", async () => {
		const user = userEvent.setup();
		const { updateLogin } = mockBridge({ protected: true, logins: [login], codePermissions: [] });
		render(<BrowserPasswordsSection />);
		await user.click(await screen.findByRole("button", { name: "Stop signing in by itself to login.example.test in Demo project" }));
		expect(updateLogin).toHaveBeenCalledWith({ id: "l1", removeAutoProjectIds: ["p1"] });
		await waitFor(() => expect(screen.queryByText("Demo project")).not.toBeInTheDocument());
	});

	it("changes the account and sends a new password write-only", async () => {
		const user = userEvent.setup();
		const { updateLogin } = mockBridge({ protected: true, logins: [login], codePermissions: [] });
		render(<BrowserPasswordsSection />);
		await user.click(await screen.findByRole("button", { name: "Change" }));
		const account = screen.getByRole("textbox");
		await user.clear(account);
		await user.type(account, "ann2");
		await user.type(screen.getByPlaceholderText("New password (leave empty to keep)"), "made-up-new");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(updateLogin).toHaveBeenCalledWith({ id: "l1", account: "ann2", password: "made-up-new" });
		await waitFor(() => expect(screen.queryByPlaceholderText("New password (leave empty to keep)")).not.toBeInTheDocument());
		expect(document.body.innerHTML).not.toContain("made-up-new");
	});

	it("asks before deleting a login", async () => {
		const user = userEvent.setup();
		const { removeLogin } = mockBridge({ protected: true, logins: [login], codePermissions: [] });
		render(<BrowserPasswordsSection />);
		await user.click(await screen.findByRole("button", { name: "Delete login ann for login.example.test" }));
		expect(removeLogin).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Delete" }));
		expect(removeLogin).toHaveBeenCalledWith("l1");
	});

	it("lists the sites the agent may always read the code for, and removes one", async () => {
		const user = userEvent.setup();
		const { removeCodePermission } = mockBridge({
			protected: false,
			logins: [],
			codePermissions: [{ origin: "https://login.example.test", host: "login.example.test", lookalike: false, projectId: "p1", projectName: "Demo project" }],
		});
		render(<BrowserPasswordsSection />);
		expect(await screen.findByText("Always allowed to read the sign-in code from email")).toBeVisible();
		expect(screen.getByText("Demo project")).toBeVisible();
		expect(screen.queryByText(/No saved logins yet/)).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Stop allowing login.example.test in Demo project" }));
		expect(removeCodePermission).toHaveBeenCalledWith({ origin: "https://login.example.test", projectId: "p1" });
		await waitFor(() => expect(screen.queryByText("Demo project")).not.toBeInTheDocument());
	});
});
