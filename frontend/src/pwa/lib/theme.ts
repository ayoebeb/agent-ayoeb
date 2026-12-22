// The phone follows its own dark or light setting; tokens.css has both palettes.
const QUERY = "(prefers-color-scheme: light)";

export function applyTheme(root: HTMLElement, light: boolean) {
	if (light) root.setAttribute("data-theme", "light");
	else root.removeAttribute("data-theme");
}

export function followSystemTheme(root: HTMLElement = document.documentElement, match: typeof window.matchMedia | undefined = window.matchMedia?.bind(window)) {
	if (!match) return () => undefined;
	const list = match(QUERY);
	const update = () => applyTheme(root, list.matches);
	update();
	list.addEventListener?.("change", update);
	return () => list.removeEventListener?.("change", update);
}
