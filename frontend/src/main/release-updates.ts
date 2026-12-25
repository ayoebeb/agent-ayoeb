import { existsSync } from "node:fs";
import path from "node:path";
import { UPDATE_SETTINGS_FILE_NAME, writeUpdateSettings } from "./update-settings";

// Updates for the installed Windows app come from the GitHub releases of the
// repository baked into app-update.yml (see makers/update-feed.ts). The app
// checks, downloads in the background and shows "update ready"; it never
// restarts by itself: the install only happens when the owner clicks restart.

/** True when this run takes updates from the releases feed. */
export function releaseUpdatesActive(input: {
	platform: NodeJS.Platform;
	isPackaged: boolean;
	env: NodeJS.ProcessEnv;
}): boolean {
	if (input.platform !== "win32" || !input.isPackaged) return false;
	const off = input.env.AO_DISABLE_UPDATES?.trim().toLowerCase();
	return !(off === "1" || off === "true" || off === "yes" || off === "on");
}

/**
 * First run: switch background download on without a prompt (the owner decided
 * how updates arrive, and there is no second channel to choose). An existing
 * settings file, such as an earlier "not now", is left exactly as it is.
 */
export async function seedUpdateDefaults(stateDir: string): Promise<boolean> {
	if (existsSync(path.join(stateDir, UPDATE_SETTINGS_FILE_NAME))) return false;
	await writeUpdateSettings(stateDir, {
		enabled: true,
		channel: "latest",
		nightlyAck: false,
		feature: null,
	});
	return true;
}
