import path from "node:path";

/** The directory the desktop app keeps its own state in; AO_DATA_DIR overrides the default. */
export function resolveDesktopDataDir(
	env: Record<string, string | undefined>,
	homeDir: string,
	launchWorkingDirectory: string,
	isPackaged: boolean,
): string {
	const configured = env.AO_DATA_DIR?.trim();
	if (configured) return path.resolve(launchWorkingDirectory, configured);
	return path.resolve(homeDir, ".ao", isPackaged ? "data" : path.join("dev", "data"));
}
