import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";

const saved = vi.hoisted(() => ({ entries: [] as Array<{ hostId: string; label: string; url: string; accountBound?: boolean }> }));
const account = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated", userId: "user-a", cloudUrl: "" }));
const directory = vi.hoisted(() => ({ delete: vi.fn(async () => undefined) }));
const remotes = vi.hoisted(() => ({
	list: vi.fn(async () => saved.entries),
	add: vi.fn(async ({ label, url }: { label: string; url: string }) => {
		saved.entries = [{ hostId: "box-a", label, url }];
		return "online" as "online" | "incompatible";
	}),
	connect: vi.fn(async (url: string) => ({ hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" })),
	disconnect: vi.fn(async () => undefined),
	remove: vi.fn(async () => undefined),
	linkAccountHost: vi.fn(async () => undefined),
	update: vi.fn(async (_oldUrl: string, changes: { label?: string; url?: string }) => {
		saved.entries = saved.entries.map((host) => ({ ...host, label: changes.label ?? host.label, url: changes.url ?? host.url }));
		return "online" as const;
	}),
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { remotes } }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, signIn: vi.fn(), session: account.status === "authenticated" ? { user: { id: account.userId } } : null }) }));
vi.mock("../../lib/account-remote-hosts", () => ({ deleteAccountRemoteHost: directory.delete, listAccountRemoteHosts: vi.fn(async () => []) }));
vi.mock("./ThisComputerAccess", () => ({ ThisComputerAccess: () => null }));
vi.mock("../../hooks/useCloudLocalAuth", () => ({ useCloudLocalAuth: () => ({ available: false }) }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: account.cloudUrl } }) }));

import { RemoteHostsSettings } from "./RemoteHostsSettings";

const renderSettings = () => render(<QueryClientProvider client={new QueryClient()}><RemoteHostsSettings /></QueryClientProvider>);

afterEach(() => {
	account.status = "authenticated";
	account.userId = "user-a";
	account.cloudUrl = "";
	directory.delete.mockClear();
	remotes.linkAccountHost.mockClear();
	saved.entries = [];
	useUiStore.setState({ remoteHosts: false });
	remotes.connect.mockClear();
	remotes.list.mockClear();
	remotes.add.mockClear();
	remotes.update.mockClear();
	remotes.remove.mockClear();
});

it("lists saved hosts and offers pairing without a vendor sign-in", async () => {
	account.status = "unauthenticated";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://100.72.229.52:3001" }];
	renderSettings();
	expect(await screen.findByRole("button", { name: "Edit Box A" })).toBeVisible();
	expect(screen.getByRole("textbox", { name: "Address" })).toBeVisible();
	expect(screen.getByText(/No account is needed/)).toBeVisible();
	// Nothing in this section asks for the vendor account or links this computer to it.
	expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
	expect(screen.queryByText("Allow access from your devices")).toBeNull();
});

it("does not connect a newly paired host after Remote hosts is turned off", async () => {
	useUiStore.setState({ remoteHosts: true });
	let finishAdd: ((health: "online") => void) | undefined;
	remotes.add.mockImplementationOnce(() => new Promise((resolve) => { finishAdd = resolve; }));
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Connection password"), { target: { value: "secret123" } });
	const submit = screen.getByRole("button", { name: "Add host" });
	fireEvent.click(submit);
	expect(submit).toBeDisabled();
	act(() => useUiStore.setState({ remoteHosts: false }));
	await act(async () => finishAdd?.("online"));
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(""));
	expect(remotes.connect).not.toHaveBeenCalled();
});

it("pairs a host and shows it in the saved-host list", async () => {
	renderSettings();
	expect(screen.getByRole("switch", { name: "Connect to remote hosts" })).toHaveAttribute("aria-checked", "false");
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Connection password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByText("Box A")).toBeVisible());
	expect(screen.getByRole("switch", { name: "Connect to remote hosts" })).toHaveAttribute("aria-checked", "true");
	expect(remotes.add).toHaveBeenCalledWith({ label: "Box A", url: "http://box-a:3001", password: "secret123" });
	expect(screen.getByLabelText("Connection password")).toHaveAttribute("type", "password");
});

it("explains an incompatible host without adding it", async () => {
	remotes.add.mockResolvedValueOnce("incompatible");
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Connection password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Update Ayo"));
	expect(saved.entries).toEqual([]);
});

it("explains how to re-pair a saved host without an identity", async () => {
	saved.entries = [{ hostId: "", label: "Old Box", url: "http://old-box:3001" }];
	renderSettings();
	await screen.findByText(/Old Box/);
	expect(screen.getByText(/edit this host and enter its connection password/i)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Edit Old Box" }));
	expect(screen.getByLabelText("Connection password")).toBeRequired();
	fireEvent.change(screen.getByLabelText("Connection password"), { target: { value: "new-secret" } });
	fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenCalledWith({
		label: "Old Box",
		url: "http://old-box:3001",
		password: "new-secret",
	}));
	expect(remotes.update).not.toHaveBeenCalled();
});

it("edits a saved host without reading or replacing its password", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	await screen.findByRole("button", { name: "Edit Box A" });
	fireEvent.click(screen.getByRole("button", { name: "Edit Box A" }));
	expect(screen.getByLabelText("Connection password")).toHaveValue("");
	expect(screen.getByLabelText("Connection password")).not.toBeRequired();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Office" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://office:3011" } });
	fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	await waitFor(() => expect(remotes.update).toHaveBeenCalledWith("http://box-a:3001", {
		label: "Office",
		url: "http://office:3011",
	}, { hostId: "box-a", accountBound: false }));
	expect(await screen.findByText("Office")).toBeVisible();
});

it("requires confirmation before forgetting a host", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	remotes.remove.mockImplementationOnce(async () => { saved.entries = []; });
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Remove Box A" }));
	expect(remotes.remove).not.toHaveBeenCalled();
	expect(screen.getByText(/Sessions keep running on that host/i)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(remotes.remove).toHaveBeenCalledWith("http://box-a:3001", { hostId: "box-a", accountBound: false }));
	expect(await screen.findByText("No hosts yet. Add one below.")).toBeVisible();
});

it("saves a pairing without touching the vendor account, even when signed in", async () => {
	account.cloudUrl = "https://cloud.example";
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://100.72.229.52:3001" } });
	fireEvent.change(screen.getByLabelText("Connection password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByText("Box A")).toBeVisible());
	expect(remotes.linkAccountHost).not.toHaveBeenCalled();
});

it("removes a direct pairing without a vendor call, and an account-listed host from the directory too", async () => {
	account.cloudUrl = "https://cloud.example";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001", accountBound: false }, { hostId: "box-b", label: "Box B", url: "https://box-b.example", accountBound: true }];
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Remove Box A" }));
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(remotes.remove).toHaveBeenCalledWith("http://box-a:3001", { hostId: "box-a", accountBound: false }));
	expect(directory.delete).not.toHaveBeenCalled();
	fireEvent.click(await screen.findByRole("button", { name: "Remove Box B" }));
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(remotes.remove).toHaveBeenCalledWith("https://box-b.example", { hostId: "box-b", accountBound: true }));
	expect(directory.delete).toHaveBeenCalledWith("https://cloud.example", "box-b");
});

it("drops the previous account's hosts when the account changes", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	const view = renderSettings();
	await screen.findByText("Box A");
	remotes.list.mockImplementationOnce(() => new Promise(() => undefined));
	account.userId = "user-b";
	view.rerender(<QueryClientProvider client={new QueryClient()}><RemoteHostsSettings /></QueryClientProvider>);
	await waitFor(() => expect(screen.queryByText("Box A")).toBeNull());
});

it("closes a pending removal and clears the form when the account changes", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	const view = renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Edit Box A" }));
	fireEvent.change(screen.getByLabelText("Connection password"), { target: { value: "typed" } });
	fireEvent.click(screen.getByRole("button", { name: "Remove Box A" }));
	expect(screen.getByText(/Sessions keep running on that host/i)).toBeVisible();
	account.userId = "user-b";
	view.rerender(<QueryClientProvider client={new QueryClient()}><RemoteHostsSettings /></QueryClientProvider>);
	await waitFor(() => expect(screen.queryByText(/Sessions keep running on that host/i)).toBeNull());
	expect(screen.getByLabelText("Connection password")).toHaveValue("");
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
});
