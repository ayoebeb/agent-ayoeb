import { apiErrorException } from "../../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { isMacPlatform } from "../../lib/platform";
import { usesPreviewWorkspaceData } from "../../lib/preview-mode";
import { useUiStore, type GlobalSettingsSection } from "../../stores/ui-store";
import { Button } from "../ui/button";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type ChromeStatus = components["schemas"]["ControllersBrowserChromeStatusResponse"];
type Browser = components["schemas"]["ControllersBrowserChromeBrowser"];

export const browserChromeQueryKey = ["browser-chrome"] as const;

const SECTION_ID = "browserChrome";

/**
 * Open Settings → Browser and bring "Agents in your browser" into view. The
 * section renders after the page switches, so wait for it briefly.
 */
export function openChromeAgentsSettings(open: (section?: GlobalSettingsSection) => void): void {
	open("browserProfiles");
	const deadline = Date.now() + 1_500;
	const reveal = () => {
		const section = document.querySelector<HTMLElement>(`[data-section="${SECTION_ID}"]`);
		if (section) {
			section.scrollIntoView?.({ block: "start", behavior: "smooth" });
			return;
		}
		if (Date.now() < deadline) requestAnimationFrame(reveal);
	};
	requestAnimationFrame(reveal);
}

const previewStatus: ChromeStatus = {
	enabled: false,
	connected: false,
	extensionId: "eefgahhblbmjpccfcnpkhkadgcccnibg",
	extensionPath: "~/.ao/data/browser-chrome/extension",
	extensionBundled: true,
	hostPath: "~/.ao/data/browser-chrome/ao-browser-host",
	browsers: [
		{ id: "chrome", name: "Google Chrome", extensionsPage: "chrome://extensions", installed: true, registered: false, connected: false, location: "" },
		{ id: "brave", name: "Brave", extensionsPage: "brave://extensions", installed: true, registered: false, connected: false, location: "" },
	],
};

// The browsers on this computer. Detection can miss an unusual install; then the
// ones that can read the registration are listed instead.
function listedBrowsers(status: ChromeStatus): Browser[] {
	const detected = status.browsers.filter((browser) => browser.installed || browser.connected);
	return detected.length > 0 ? detected : status.browsers.filter((browser) => browser.registered);
}

async function fetchChromeStatus(): Promise<ChromeStatus> {
	if (usesPreviewWorkspaceData) return previewStatus;
	const { data, error } = await apiClient.GET("/api/v1/browser/chrome");
	if (error || !data) throw apiErrorException(error);
	return data;
}

// Chrome mode lets agents browse in the user's own Chrome or Brave through the
// Ayo Browser Bridge extension. Setup registers AO's native host (one
// registration, which browsers on Windows and macOS share) and, with a single
// browser, takes the user to its extensions page with the folder path on the
// clipboard. A browser only lets a person load an unpacked extension, so those
// steps remain.
export function BrowserChromeSection() {
	const { t } = useTranslation();
	const developerMode = useUiStore((state) => state.developerMode);
	const queryClient = useQueryClient();
	const [copied, setCopied] = useState<Browser["id"]>();
	const [openFailed, setOpenFailed] = useState<Browser["id"]>();
	const query = useQuery({ queryKey: browserChromeQueryKey, queryFn: fetchChromeStatus, refetchInterval: 3000 });
	const change = useMutation({
		mutationFn: async (enable: boolean) => {
			if (usesPreviewWorkspaceData) return;
			const { data, error } = enable
				? await apiClient.POST("/api/v1/browser/chrome")
				: await apiClient.DELETE("/api/v1/browser/chrome");
			if (error || !data) throw apiErrorException(error);
			queryClient.setQueryData(browserChromeQueryKey, data);
			const [only, ...others] = listedBrowsers(data);
			if (enable && !data.connected && data.extensionBundled && only && others.length === 0) {
				await startLoading(only.id, data.extensionPath);
			}
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: browserChromeQueryKey }),
	});

	const status = query.data;
	const browsers = status ? listedBrowsers(status) : [];
	const state = !status
		? ""
		: !status.enabled
			? t("settings.browserChrome.status.notSetUp")
			: status.connected
				? t("settings.browserChrome.status.connected", { version: status.clientVersion ?? "" })
				: t("settings.browserChrome.status.setUp");
	// An extension from before it named its browser connects without one.
	const unnamedConnection = Boolean(status?.connected) && !status?.browsers.some((browser) => browser.connected);

	const copyPath = async (browser: Browser["id"], path: string) => {
		await navigator.clipboard.writeText(path);
		setCopied(browser);
		setTimeout(() => setCopied(undefined), 1500);
	};

	// One click: the path is ready to paste by the time the browser's page appears.
	async function startLoading(browser: Browser["id"], path: string) {
		setOpenFailed(undefined);
		await copyPath(browser, path).catch(() => undefined);
		await aoBridge.app.openChromeExtensions(browser).catch(() => setOpenFailed(browser));
	}

	// A developer-mode feature; stays visible once set up so Remove is reachable.
	if (!developerMode && !status?.enabled) return null;

	return (
		<SettingsSection title={t("settings.browserChrome.title")} sectionId={SECTION_ID} grouped>
			<SettingsRow
				label={t("settings.browserChrome.mode")}
				description={
					<>
						<span role="status">{state}</span>
						{status && !status.extensionBundled ? (
							<span className="mt-1 block text-error">{t("settings.browserChrome.bundleMissing")}</span>
						) : null}
						{change.error ? (
							<span className="mt-1 block text-error">
								{t("settings.browserChrome.setupFailed", { message: change.error.message })}
							</span>
						) : null}
						{query.error ? <span className="mt-1 block text-error">{query.error.message}</span> : null}
					</>
				}
			>
				<Button
					disabled={!status || change.isPending}
					onClick={() => change.mutate(!status?.enabled)}
					size="sm"
					type="button"
					variant={status?.enabled ? "ghost" : "primary"}
				>
					{status?.enabled ? t("settings.browserChrome.remove") : t("settings.browserChrome.setup")}
				</Button>
			</SettingsRow>
			<SettingsRow
				label={t("settings.browserChrome.about")}
				description={
					<>
						<span className="block">{t("settings.browserChrome.description")}</span>
						<span className="mt-1 block">{t("settings.browserChrome.oneAtATime")}</span>
					</>
				}
			/>
			{browsers.map((browser) => {
				const name = browser.name;
				// Without its own registration this browser cannot reach Ayo yet.
				const needsSetup = Boolean(status?.enabled) && !browser.registered && !browser.connected;
				const loading = status?.enabled && browser.registered && !browser.connected && !unnamedConnection && status.extensionBundled;
				return (
					<Fragment key={browser.id}>
						<SettingsRow
							label={name}
							description={t(
								browser.connected
									? "settings.browserChrome.browser.connected"
									: needsSetup
										? "settings.browserChrome.browser.needsSetup"
										: "settings.browserChrome.browser.notConnected",
							)}
						>
							{needsSetup ? (
								<Button disabled={change.isPending} onClick={() => change.mutate(true)} size="sm" type="button" variant="primary">
									{t("settings.browserChrome.setup")}
								</Button>
							) : null}
						</SettingsRow>
						{loading ? (
							<SettingsRow
								label={t("settings.browserChrome.loadTitle", { browser: name })}
								description={
									<>
										<ol className="list-decimal space-y-1 pl-4">
											<li>{t("settings.browserChrome.loadStep1", { browser: name, page: browser.extensionsPage })}</li>
											<li>{t(isMacPlatform() ? "settings.browserChrome.loadStep2Mac" : "settings.browserChrome.loadStep2Other")}</li>
											<li>{t("settings.browserChrome.loadStep3", { browser: name })}</li>
										</ol>
										{openFailed === browser.id ? (
											<span className="mt-1 block text-error">
												{t("settings.browserChrome.openFailed", { browser: name, page: browser.extensionsPage })}
											</span>
										) : null}
										<span className="mt-1 block font-mono break-all">{status.extensionPath}</span>
										<span className="mt-1 block">
											{t("settings.browserChrome.extensionId")}: <span className="font-mono">{status.extensionId}</span>
										</span>
									</>
								}
							>
								<div className="flex items-center gap-2">
									<Button onClick={() => void copyPath(browser.id, status.extensionPath)} size="sm" type="button" variant="ghost">
										{copied === browser.id ? t("settings.browserChrome.copied") : t("settings.browserChrome.copyPath")}
									</Button>
									<Button onClick={() => void startLoading(browser.id, status.extensionPath)} size="sm" type="button" variant="primary">
										{t("settings.browserChrome.openBrowser", { browser: name })}
									</Button>
								</div>
							</SettingsRow>
						) : null}
					</Fragment>
				);
			})}
			{status?.enabled ? (
				<SettingsRow label={t("settings.browserChrome.agentsTitle")} description={t("settings.browserChrome.agentsHint")} />
			) : null}
		</SettingsSection>
	);
}
