import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { announceUpdate, watchServiceWorkerUpdate } from "./lib/app-notices";
import { installPress } from "./lib/press";
import { watchAppHeight, watchPageScroll } from "./lib/viewport";
import { followSystemTheme } from "./lib/theme";
import "./pwa.css";

followSystemTheme();

// The installed iPhone app can start one status bar short of the screen; this sets the real height for every full-height screen.
watchAppHeight();
// In the installed app the page itself never stays scrolled.
watchPageScroll();

// A control shows it was touched on pointer-down, before the engine would set :active.
installPress();
// iOS Safari also needs something listening for touches before it shows :active at all.
document.addEventListener("touchstart", () => undefined, { passive: true });

const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: 1, staleTime: 2_000, refetchOnWindowFocus: true } },
});

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<App />
		</QueryClientProvider>
	</StrictMode>,
);

// The service worker keeps only the app's own files, so the app opens even when
// the PC is asleep. It needs HTTPS (or localhost), so a plain LAN page skips it.
if ("serviceWorker" in navigator) {
	// A newer worker taking over means a newer app is ready: say so, and let the person choose when to reload.
	watchServiceWorkerUpdate(navigator.serviceWorker, announceUpdate);
	window.addEventListener("load", () => {
		void navigator.serviceWorker
			.register("./sw.js", { scope: "./" })
			.then((registration) => {
				// An installed app can stay open for days: look for a new version when you come back to it.
				document.addEventListener("visibilitychange", () => {
					if (document.visibilityState === "visible") void registration.update().catch(() => undefined);
				});
			})
			.catch(() => undefined);
	});
}
