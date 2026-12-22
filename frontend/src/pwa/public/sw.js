// Keeps the app's own files so it opens when the PC is asleep. It never touches
// the API: only GET requests for files below this worker's own scope (/m/) are
// answered here, and the daemon's /api/ lives outside that scope.
const CACHE = "ayo-shell-v1";
const SHELL = ["./", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png"];
const scopePath = new URL(self.registration.scope).pathname;

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(SHELL))
			.then(() => self.skipWaiting()),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
			.then(() => self.clients.claim()),
	);
});

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin || !url.pathname.startsWith(scopePath) || url.pathname.startsWith("/api/")) return;
	// Network first, so an update to the app arrives at once; the saved copy is the fallback.
	event.respondWith(
		fetch(request)
			.then((response) => {
				if (response.ok && response.type === "basic") {
					const copy = response.clone();
					void caches.open(CACHE).then((cache) => cache.put(request, copy));
				}
				return response;
			})
			.catch(() => caches.match(request).then((saved) => saved || (request.mode === "navigate" ? caches.match("./") : undefined)).then((saved) => saved || Response.error())),
	);
});
