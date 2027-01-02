/**
 * Whether the owner has touched this page yet (a click, a tap or a key) since it was
 * loaded. A project that appears before that (the app coming back on the last used
 * project, a list loading in the background) was not opened by the owner.
 */
let acted = false;

function mark() {
	acted = true;
	if (typeof window === "undefined") return;
	window.removeEventListener("pointerdown", mark, true);
	window.removeEventListener("keydown", mark, true);
}

if (typeof window !== "undefined") {
	window.addEventListener("pointerdown", mark, true);
	window.addEventListener("keydown", mark, true);
}

export function userHasActed(): boolean {
	return acted;
}
