import { ProjectSettingsSection as SettingsSection } from "@aoagents/product-ui";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserDownloadProjectSettings } from "../../../shared/browser-downloads";
import { aoBridge } from "../../lib/bridge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";

/**
 * Where this project's Browser panel saves downloads, and whether it asks
 * first. Changed here only: the desktop app keeps it, and neither the CLI nor
 * a page can reach it.
 */
export function ProjectBrowserDownloadsSettings({ projectId, projectName }: { projectId: string; projectName: string }) {
	const { t } = useTranslation();
	const [settings, setSettings] = useState<BrowserDownloadProjectSettings | null>(null);
	const [error, setError] = useState("");

	useEffect(() => {
		let cancelled = false;
		void aoBridge.browser.downloads.getProjectSettings({ projectId, projectName }).then(
			(next) => { if (!cancelled) setSettings(next); },
			() => { if (!cancelled) setError(t("settings.project.browserDownloadsError")); },
		);
		return () => { cancelled = true; };
	}, [projectId, projectName, t]);

	const change = useCallback(async (input: { folder?: string | null; askFirst?: boolean }) => {
		try {
			setSettings(await aoBridge.browser.downloads.setProjectSettings({ projectId, projectName, ...input }));
			setError("");
		} catch (failure) {
			// The app says why in plain words (not a full path, not writable, ...).
			const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']*': (Error: )?/u, "") : "";
			setError(message || t("settings.project.browserDownloadsError"));
		}
	}, [projectId, projectName, t]);

	const choose = useCallback(async () => {
		const folder = await aoBridge.app.chooseDirectory({
			title: t("settings.project.browserDownloadsChooseTitle"),
			defaultPath: settings?.effectiveFolder ?? settings?.defaultFolder,
		});
		if (folder) await change({ folder });
	}, [change, settings, t]);

	if (!settings && !error) return null;
	const folderText = settings?.effectiveFolder ?? settings?.defaultFolder ?? "";
	return (
		<SettingsSection title={t("settings.project.browserDownloads")} grouped>
			<SettingsRow
				label={t("settings.project.browserDownloadsFolder")}
				description={settings?.askFirst
					? t("settings.project.browserDownloadsAsking")
					: t("settings.project.browserDownloadsFolderDescription", { folder: folderText })}
			>
				<div className="flex items-center gap-1.5">
					{settings?.folder ? (
						<Button type="button" variant="quiet" size="sm" onClick={() => void change({ folder: null })}>
							{t("settings.project.browserDownloadsUseDefault")}
						</Button>
					) : null}
					<Button type="button" variant="secondary" size="sm" onClick={() => void choose()}>
						{t("settings.project.browserDownloadsChoose")}
					</Button>
				</div>
			</SettingsRow>
			<SettingsRow
				label={t("settings.project.browserDownloadsAskFirst")}
				description={t("settings.project.browserDownloadsAskFirstDescription")}
			>
				<Switch
					aria-label={t("settings.project.browserDownloadsAskFirst")}
					checked={settings?.askFirst ?? false}
					id="project-browser-downloads-ask-first"
					onCheckedChange={(askFirst) => void change({ askFirst })}
				/>
			</SettingsRow>
			{error ? <p className="settings-row-bar text-xs text-error" role="alert">{error}</p> : null}
		</SettingsSection>
	);
}
