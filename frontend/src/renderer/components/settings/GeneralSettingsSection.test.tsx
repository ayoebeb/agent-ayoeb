import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../hooks/useSettings";
import { useUiStore } from "../../stores/ui-store";

const { settingsMock, updateRetentionMock, updateUsageLimitResumeMock, updateOrchestratorWaitingMock, updateAutopilotMock, setSoundMock } = vi.hoisted(() => ({
	settingsMock: vi.fn(),
	updateRetentionMock: vi.fn(),
	updateUsageLimitResumeMock: vi.fn(),
	updateOrchestratorWaitingMock: vi.fn(),
	updateAutopilotMock: vi.fn(),
	setSoundMock: vi.fn(),
}));

const idle = { update: vi.fn(), saving: false, error: undefined };
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
	useUpdateSessionInterface: () => idle,
	useUpdateVersionRefresh: () => idle,
	useUpdateSessionRetention: () => ({ update: updateRetentionMock, saving: false, error: undefined }),
	useUpdateUsageLimitResume: () => ({ update: updateUsageLimitResumeMock, saving: false, error: undefined }),
	useUpdateOrchestratorWaiting: () => ({ update: updateOrchestratorWaitingMock, saving: false, error: undefined }),
	useUpdateAutopilotMaxIterations: () => ({ update: updateAutopilotMock, saving: false, error: undefined }),
}));

// The desktop app plays the sound, so its switch lives in the app's own UI settings.
vi.mock("../../lib/bridge", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../lib/bridge")>();
	return {
		...original,
		aoBridge: {
			...original.aoBridge,
			uiSettings: {
				get: async () => ({ locale: "en", soundNotificationsEnabled: true, orchestratorWaitingSoundEnabled: true, terminalShell: { kind: "auto" } }),
				set: setSoundMock,
			},
		},
	};
});

vi.mock("../../hooks/useEditorHandoff", () => ({
	useEditorPreference: () => ({ data: { editors: [] }, isPending: false, isError: false }),
	useSetPreferredEditor: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}));

// The real rows read the cloud gate and the CLI link; this file covers retention.
vi.mock("./DefaultCloudSandboxRow", () => ({ DefaultCloudSandboxSection: () => null }));
vi.mock("./CliLinkSettingsRow", () => ({ CliLinkSettings: () => null }));
vi.mock("./StorageSection", () => ({ StorageSection: () => null }));

import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { TooltipProvider } from "../ui/tooltip";

function renderSection() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				<GeneralSettingsSection />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

function settings(overrides: Partial<Settings>): Settings {
	return {
		defaultSessionMode: "tui",
		harnessDefaults: {},
		chatHarnesses: [],
		client: "",
		localEnabled: true,
		cloudEnabled: false,
		cloudControlPlaneUrl: "",
		trackerIntakeEnabled: false,
		...overrides,
	};
}

beforeEach(() => {
	settingsMock.mockReset();
	updateRetentionMock.mockReset();
	updateUsageLimitResumeMock.mockReset();
	updateOrchestratorWaitingMock.mockReset();
	updateAutopilotMock.mockReset();
	setSoundMock.mockReset().mockResolvedValue({});
});

describe("autopilot iteration cap", () => {
	const cap = { name: "Most iterations per task" };

	it("shows the daemon's cap and saves the one the user picks", async () => {
		settingsMock.mockReturnValue(settings({ autopilotMaxIterations: 30 }));
		renderSection();

		expect(screen.getByRole("button", cap)).toHaveTextContent("30 iterations");
		await userEvent.click(screen.getByRole("button", cap));
		await userEvent.click(await screen.findByRole("menuitem", { name: "50 iterations" }));

		expect(updateAutopilotMock).toHaveBeenCalledWith(50);
	});

	it("shows a cap set outside the menu as itself", () => {
		settingsMock.mockReturnValue(settings({ autopilotMaxIterations: 7 }));
		renderSection();

		expect(screen.getByRole("button", cap)).toHaveTextContent("7 iterations");
	});

	it("hides the control on a daemon that predates Autopilot", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();

		expect(screen.queryByRole("button", cap)).not.toBeInTheDocument();
	});
});

describe("orchestrator waiting alerts", () => {
	const withAlerts = (overrides: Partial<Settings> = {}) =>
		settings({ orchestratorWaitingEnabled: true, orchestratorWaitingRenotifyMinutes: 10, ...overrides });

	it("is on by default with a ten-minute reminder", () => {
		settingsMock.mockReturnValue(withAlerts());
		renderSection();

		expect(screen.getByRole("switch", { name: "Tell me when an orchestrator is waiting for me" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Play a sound when an orchestrator is waiting" })).toBeChecked();
		expect(screen.getByRole("button", { name: "Remind me again if I have not replied" })).toHaveTextContent("After 10 minutes");
	});

	// The daemon rejects a partial write, so each change carries the other value.
	it("turns the notification off without losing the reminder delay", async () => {
		settingsMock.mockReturnValue(withAlerts({ orchestratorWaitingRenotifyMinutes: 30 }));
		renderSection();

		await userEvent.click(screen.getByRole("switch", { name: "Tell me when an orchestrator is waiting for me" }));

		expect(updateOrchestratorWaitingMock).toHaveBeenCalledWith({ enabled: false, renotifyMinutes: 30 });
	});

	it("saves the chosen reminder delay, including no reminder, and keeps the switch as it is", async () => {
		settingsMock.mockReturnValue(withAlerts());
		renderSection();

		await userEvent.click(screen.getByRole("button", { name: "Remind me again if I have not replied" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "After 30 minutes" }));
		expect(updateOrchestratorWaitingMock).toHaveBeenLastCalledWith({ enabled: true, renotifyMinutes: 30 });

		await userEvent.click(screen.getByRole("button", { name: "Remind me again if I have not replied" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Never" }));
		expect(updateOrchestratorWaitingMock).toHaveBeenLastCalledWith({ enabled: true, renotifyMinutes: 0 });
	});

	it("shows a delay set outside the menu as itself", () => {
		settingsMock.mockReturnValue(withAlerts({ orchestratorWaitingRenotifyMinutes: 17 }));
		renderSection();

		expect(screen.getByRole("button", { name: "Remind me again if I have not replied" })).toHaveTextContent("After 17 minutes");
	});

	it("saves the sound preference in the app, separately from the general sound", async () => {
		settingsMock.mockReturnValue(withAlerts());
		renderSection();

		await userEvent.click(screen.getByRole("switch", { name: "Play a sound when an orchestrator is waiting" }));

		expect(setSoundMock).toHaveBeenCalledWith({ orchestratorWaitingSoundEnabled: false });
		expect(setSoundMock).not.toHaveBeenCalledWith(expect.objectContaining({ soundNotificationsEnabled: expect.anything() }));
	});

	it("leaves the sound and reminder controls off while the notification is off", () => {
		settingsMock.mockReturnValue(withAlerts({ orchestratorWaitingEnabled: false }));
		renderSection();

		expect(screen.getByRole("switch", { name: "Tell me when an orchestrator is waiting for me" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Play a sound when an orchestrator is waiting" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Remind me again if I have not replied" })).toBeDisabled();
	});

	it("hides the controls on a daemon that cannot apply them", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();

		expect(screen.queryByRole("switch", { name: "Tell me when an orchestrator is waiting for me" })).not.toBeInTheDocument();
	});
});

describe("archived session retention", () => {
	it("saves the chosen number of days", async () => {
		settingsMock.mockReturnValue(settings({ sessionRetentionDays: 0 }));
		renderSection();

		const menu = screen.getByRole("button", { name: "Delete archived sessions" });
		expect(menu).toHaveTextContent("Never");
		await userEvent.click(menu);
		await userEvent.click(await screen.findByRole("menuitem", { name: "After 30 days" }));

		expect(updateRetentionMock).toHaveBeenCalledWith(30);
	});

	it("shows a value set outside the menu as itself", () => {
		settingsMock.mockReturnValue(settings({ sessionRetentionDays: 14 }));
		renderSection();

		expect(screen.getByRole("button", { name: "Delete archived sessions" })).toHaveTextContent("After 14 days");
	});

	it("hides the control on a daemon that cannot apply it", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();

		expect(screen.queryByRole("button", { name: "Delete archived sessions" })).not.toBeInTheDocument();
	});
});

describe("continuing sessions after a usage limit", () => {
	it("turns the automatic resume off and keeps the cap", async () => {
		settingsMock.mockReturnValue(settings({ usageLimitAutoResume: true, usageLimitMaxResumes: 3 }));
		renderSection();

		await userEvent.click(screen.getByRole("switch", { name: "Continue after a usage limit" }));

		expect(updateUsageLimitResumeMock).toHaveBeenCalledWith({ enabled: false, maxConcurrent: 3 });
	});

	it("saves the most sessions that continue at once", async () => {
		settingsMock.mockReturnValue(settings({ usageLimitAutoResume: true, usageLimitMaxResumes: 3 }));
		renderSection();

		const menu = screen.getByRole("button", { name: "Most that continue at once" });
		expect(menu).toHaveTextContent("3");
		await userEvent.click(menu);
		await userEvent.click(await screen.findByRole("menuitem", { name: "2" }));

		expect(updateUsageLimitResumeMock).toHaveBeenCalledWith({ enabled: true, maxConcurrent: 2 });
	});

	it("hides the cap while the setting is off", () => {
		settingsMock.mockReturnValue(settings({ usageLimitAutoResume: false, usageLimitMaxResumes: 3 }));
		renderSection();

		expect(screen.getByRole("switch", { name: "Continue after a usage limit" })).not.toBeChecked();
		expect(screen.queryByRole("button", { name: "Most that continue at once" })).not.toBeInTheDocument();
	});

	it("hides the control on a daemon that cannot apply it", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();

		expect(screen.queryByRole("switch", { name: "Continue after a usage limit" })).not.toBeInTheDocument();
	});
});

describe("RAM and CPU status setting", () => {
	it("is on by default and hides the corner status when switched off", async () => {
		settingsMock.mockReturnValue(settings({}));
		useUiStore.setState({ resourceStatus: true });
		renderSection();

		const toggle = screen.getByRole("switch", { name: "Show RAM and CPU status" });
		expect(toggle).toBeChecked();
		await userEvent.click(toggle);
		expect(useUiStore.getState().resourceStatus).toBe(false);
		expect(toggle).not.toBeChecked();
	});
});
