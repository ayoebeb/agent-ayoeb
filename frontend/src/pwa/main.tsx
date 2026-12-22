import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { followSystemTheme } from "./lib/theme";
import "./pwa.css";

followSystemTheme();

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
	window.addEventListener("load", () => {
		void navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => undefined);
	});
}
