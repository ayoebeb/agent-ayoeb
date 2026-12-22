// Builds the phone web app (src/pwa) into dist-pwa. scripts/build-phone-app.mjs
// copies the result into backend/internal/mobilepwa/app, which the daemon embeds
// and serves at /m/ on the Connect Mobile listener.
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
	root: fileURLToPath(new URL("./src/pwa", import.meta.url)),
	// Relative URLs: the app works at any address, and behind a reverse proxy.
	base: "./",
	plugins: [react()],
	build: {
		outDir: fileURLToPath(new URL("./dist-pwa", import.meta.url)),
		emptyOutDir: true,
		target: ["es2022", "safari16"],
		sourcemap: false,
	},
});
