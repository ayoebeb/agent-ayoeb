// Keeps the app's own files so it opens when the PC is asleep. It never touches
// the API: only GET requests for files below this worker's own scope (/m/) are
// answered here, and the daemon's /api/ lives outside that scope. It also shows
// the notifications the PC sends (Web Push) and opens the card one is about; it
// stores nothing of what arrives.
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

// A notification from the PC. Every push must show something (a push that shows
// nothing costs the phone its subscription), so a message that cannot be read
// still shows a plain line. The text is the PC's, never fetched from anywhere.
function readPush(event) {
	try {
		const data = event.data ? event.data.json() : null;
		const note = data && typeof data === "object" ? data.notification : null;
		if (note && typeof note === "object") return note;
	} catch {
		// Not JSON: fall through to the plain line.
	}
	return { title: "Ayo", body: "Er wacht iets op je." };
}

// Where a notification opens: the address the PC sent, but only inside this app.
function targetOf(note) {
	try {
		const url = new URL(typeof note.navigate === "string" ? note.navigate : "", self.registration.scope);
		if (url.origin === self.location.origin && url.pathname.startsWith(scopePath)) return url.href;
	} catch {
		// Fall through to the app itself.
	}
	return self.registration.scope;
}

self.addEventListener("push", (event) => {
	const note = readPush(event);
	const title = typeof note.title === "string" && note.title ? note.title : "Ayo";
	const options = {
		body: typeof note.body === "string" ? note.body : "",
		icon: "./icons/icon-192.png",
		data: { navigate: targetOf(note) },
	};
	// The same tag replaces an earlier notification about the same thing.
	if (typeof note.tag === "string" && note.tag) options.tag = note.tag;
	const work = [self.registration.showNotification(title, options)];
	const count = Number.parseInt(String(note.app_badge ?? ""), 10);
	if (Number.isFinite(count) && self.navigator && self.navigator.setAppBadge) {
		work.push((count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge()).catch(() => undefined));
	}
	event.waitUntil(Promise.all(work));
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const target = (event.notification.data && event.notification.data.navigate) || self.registration.scope;
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
			const open = windows.find((client) => new URL(client.url).pathname.startsWith(scopePath));
			if (!open) return self.clients.openWindow(target);
			// An app that is already open is told which card to show, so it does not reload.
			open.postMessage({ type: "open-card", search: new URL(target).search });
			return open.focus();
		}),
	);
});
