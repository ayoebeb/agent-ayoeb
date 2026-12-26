// The one update address a build carries: the GitHub repository whose releases
// the app may update from, baked into the app as app-update.yml. It is the owner's
// own repository. Nothing in the app or its build names the previous maker's feed;
// makers/update-feed.test.ts keeps it that way.

export const DEFAULT_RELEASE_REPO = "ayoebeb/agent-ayoeb";

// Folder (under %LOCALAPPDATA%) where electron-updater keeps downloads. Not the
// previous maker's name: that maker's last installer still sits in its own folder
// on machines that ran it, and must never be picked up as "pending" by this build.
export const UPDATER_CACHE_DIR_NAME = "ayo-updater";

// Turns an "owner/repo" string (AO_RELEASE_REPO) into { owner, name }, falling
// back to the default when it is unset or malformed.
export function parseReleaseRepo(value: string | undefined): { owner: string; name: string } {
	const [owner, name] = (value || DEFAULT_RELEASE_REPO).split("/");
	if (!owner || !name) {
		const [defOwner, defName] = DEFAULT_RELEASE_REPO.split("/");
		return { owner: defOwner, name: defName };
	}
	return { owner, name };
}

// The app-update.yml baked into the app, which electron-updater reads at run time.
export function buildAppUpdateYml(releaseRepo: string | undefined): string {
	const { owner, name } = parseReleaseRepo(releaseRepo);
	return ["provider: github", `owner: ${owner}`, `repo: ${name}`, `updaterCacheDirName: ${UPDATER_CACHE_DIR_NAME}`, ""].join("\n");
}
