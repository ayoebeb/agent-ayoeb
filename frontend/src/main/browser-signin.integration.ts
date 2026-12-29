import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import jsQR from "jsqr";
import { app, BrowserWindow, nativeImage, WebContentsView } from "electron";
import type { AgentBrowserRuntime } from "./agent-browser-runtime";
import { createBrowserLoginStore } from "./browser-login-store";
import { createBrowserSignIn } from "./browser-signin";
import { codeRouteFor, WHATSAPP_ORIGIN } from "./browser-signin-whatsapp";
import { createBrowserViewHost } from "./browser-view-host";
import { encodeQr } from "../renderer/lib/qr-matrix";
import type { BrowserSignInState } from "../shared/browser-signin";

// Drives real Chromium through the real sign-in coordinator and browser view
// host against local login pages (loopback only, made-up logins). It covers the
// outcomes an agent can get and every way an agent could try to read the typed
// password back. Nothing here touches the real data folder or the system key
// store: the saved logins use a fake cipher in a temporary folder.

function requiredEnvironmentVariable(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const workRoot = requiredEnvironmentVariable("AO_BROWSER_SIGNIN_WORK_DIR");
app.setPath("userData", path.join(workRoot, "user-data"));

const SECRET = "made-up-Passw0rd!";
const WRONG = "made-up-wrong-guess";
const CODE = "424242";
const ACCOUNT = "ann";

type QrState = { n: number; expired: boolean; scanned: boolean; done: boolean };
type Fixture = { server: Server; base: string; posts: string[]; gets: string[]; qr: QrState; close: () => void };

// The made-up page code. Its text only exists here: pages get the grid of dark
// squares, never this text, so any copy of it elsewhere is a leak.
const qrPayload = (base: string, n: number) => `made-up-qr-payload|${base}|${n}`;
const QR_SCALE = 7;
const QR_QUIET = 4;
const QR_SIDE = (29 + 2 * QR_QUIET) * QR_SCALE;
const qrRows = (base: string, n: number, version = 3): string[] => {
	const matrix = encodeQr(qrPayload(base, n), { version });
	return Array.from({ length: matrix.modules }, (_, row) =>
		Array.from({ length: matrix.modules }, (_, col) => (matrix.isDark(row, col) ? "1" : "0")).join(""),
	);
};
const qrSvg = (rows: string[]) => {
	const total = rows.length + 2 * QR_QUIET;
	const rects = rows
		.flatMap((line, row) => [...line].map((cell, col) => (cell === "1" ? `<rect x="${col + QR_QUIET}" y="${row + QR_QUIET}" width="1" height="1"/>` : "")))
		.join("");
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${QR_SIDE}" height="${QR_SIDE}" viewBox="0 0 ${total} ${total}"><rect width="${total}" height="${total}" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
};

/** A page that shows the code in one of the ways a real page does. */
function qrPage(kind: "canvas" | "logo" | "blue" | "orange" | "tight" | "dense" | "dark" | "img" | "svg" | "flow" | "password" | "frame" | "otherframe" | "otherimg" | "crowded" | "phone", otherBase: string, mode: string): string {
	// Colours and margins of real pages: a brand colour, a margin of one module, a dense code, light on dark.
	const look = {
		blue: { fg: "#0057B8", bg: "#fff", quiet: QR_QUIET, scale: QR_SCALE },
		orange: { fg: "#FF6200", bg: "#fff", quiet: QR_QUIET, scale: QR_SCALE },
		tight: { fg: "#000", bg: "#fff", quiet: 1, scale: QR_SCALE },
		dense: { fg: "#000", bg: "#fff", quiet: 2, scale: 5 },
		dark: { fg: "#f2f2f2", bg: "#14181f", quiet: 3, scale: QR_SCALE },
	}[kind as "blue"] ?? { fg: "#000", bg: "#fff", quiet: QR_QUIET, scale: QR_SCALE };
	const drawing = `
		const S=${look.scale},Q=${look.quiet};let last=-1;
		function paint(j){const c=document.getElementById('c');if(!c)return;const n=j.rows.length,side=(n+2*Q)*S;c.width=side;c.height=side;const x=c.getContext('2d');
			x.fillStyle='${look.bg}';x.fillRect(0,0,side,side);x.fillStyle='${look.fg}';
			j.rows.forEach((r,y)=>[...r].forEach((v,i)=>{if(v==='1')x.fillRect((i+Q)*S,(y+Q)*S,S,S)}));
			${kind === "logo" ? "x.fillStyle='#8a2be2';x.fillRect(side/2-18,side/2-18,36,36);x.fillStyle='#fff';x.fillRect(side/2-8,side/2-8,16,16);" : ""}}`;
	const head = `<!doctype html><title>Phone login</title><body style="margin:8px;font:16px sans-serif"><h1>Log in with your phone</h1>`;
	const poll = (extra: string) => `<script>${drawing}
		async function tick(){const j=await (await fetch('/qr-modules${kind === "dense" ? "?v=8" : ""}')).json();${extra}}
		tick();setInterval(tick,300);</script>`;
	switch (kind) {
		case "canvas":
		case "logo":
		case "blue":
		case "orange":
		case "tight":
		case "dense":
		case "dark":
			return `${head}<canvas id="c" width="${QR_SIDE}" height="${QR_SIDE}"></canvas>${poll("if(j.n!==last){last=j.n;paint(j);}")}`;
		case "img":
			return `${head}<img id="q" width="${QR_SIDE}" height="${QR_SIDE}" src="/qr.svg?n=1"><script>
				async function tick(){const j=await (await fetch('/qr-modules')).json();if(j.n!==window.__n){window.__n=j.n;document.getElementById('q').src='/qr.svg?n='+j.n;}}
				tick();setInterval(tick,300);</script>`;
		case "svg":
			return `${head}<div id="box"></div><script>
				async function tick(){const j=await (await fetch('/qr-modules')).json();if(j.n!==window.__n){window.__n=j.n;document.getElementById('box').innerHTML=j.svg;}}
				tick();setInterval(tick,300);</script>`;
		case "flow":
			// Rotates, can expire behind a layer with its own button, asks for a number on the phone, then moves on.
			return `${head}<div id="box" style="position:relative;width:${QR_SIDE}px;height:${QR_SIDE}px"><canvas id="c" width="${QR_SIDE}" height="${QR_SIDE}"></canvas>
				<div id="gate" style="display:none;position:absolute;inset:0;background:#fff;text-align:center"><p>Code expired</p><button id="again" type="button">Refresh code</button></div></div>
				<div id="confirm" style="display:none"><p>Confirm on your phone</p><p style="font-size:34px;font-weight:700">47</p></div>
				<script>${drawing}
				document.getElementById('again').onclick=async()=>{await fetch('/qr-refresh');await tick();};
				async function tick(){const j=await (await fetch('/qr-modules')).json();
					if(j.done){location.href='/qr-complete';return;}
					document.getElementById('box').style.display=j.scanned?'none':'block';
					document.getElementById('confirm').style.display=j.scanned?'block':'none';
					document.getElementById('gate').style.display=j.expired?'block':'none';
					if(j.n!==last){last=j.n;paint(j);}}
				tick();setInterval(tick,300);</script>`;
		case "password":
			return `${head}<form method="post" action="/qr-nowhere"><input id="user" name="user" type="text" autocomplete="username"><input id="pass" name="pass" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>
				<canvas id="c" width="${QR_SIDE}" height="${QR_SIDE}"></canvas>${poll("if(j.n!==last){last=j.n;paint(j);}")}`;
		case "crowded":
			// Big pictures that are not the code, all larger than it, before the code in the page.
			return `${head}<canvas id="g" width="400" height="400"></canvas><canvas id="n" width="380" height="380"></canvas>
				<img id="i" width="350" height="350" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='350' height='350'%3E%3Cdefs%3E%3ClinearGradient id='a'%3E%3Cstop offset='0' stop-color='%23c33'/%3E%3Cstop offset='1' stop-color='%2336c'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='350' height='350' fill='url(%23a)'/%3E%3C/svg%3E">
				<canvas id="c" width="${QR_SIDE}" height="${QR_SIDE}"></canvas>
				<script>const g=document.getElementById('g').getContext('2d'),gr=g.createLinearGradient(0,0,400,400);gr.addColorStop(0,'#fa0');gr.addColorStop(1,'#08f');g.fillStyle=gr;g.fillRect(0,0,400,400);
				const nz=document.getElementById('n').getContext('2d');
				setInterval(()=>{for(let y=0;y<380;y+=4)for(let x=0;x<380;x+=4){nz.fillStyle=Math.random()<.5?'#000':'#fff';nz.fillRect(x,y,4,4);}},100);</script>${poll("if(j.n!==last){last=j.n;paint(j);}")}`;
		case "phone":
			// A page like a messenger's: the code, a "log in with phone number" control, then a number field and Next.
			// mode "code" shows an 8-character code after Next; mode "nocode" shows nothing, as a changed page would.
			return `${head}<div id="one"><canvas id="c" width="${QR_SIDE}" height="${QR_SIDE}"></canvas><div role="button" tabindex="0" id="go" style="padding:8px;border:1px solid #888;width:220px">Log in with phone number</div></div>
				<div id="two" style="display:none"><input id="phone" type="text" aria-label="Type your phone number to log in" style="width:260px"><button id="next" type="button">Next</button><div role="button" tabindex="0" id="back">Log in with QR code</div></div>
				<div id="three" style="display:none;font-size:34px"></div>
				<script>${drawing}
				document.getElementById('go').onclick=()=>{document.getElementById('one').style.display='none';document.getElementById('two').style.display='block';};
				document.getElementById('back').onclick=()=>{document.getElementById('two').style.display='none';document.getElementById('one').style.display='block';};
				window.__nexts=0;
				document.getElementById('next').onclick=()=>{window.__nexts+=1;document.getElementById('two').style.display='none';
					${mode === "code" ? "const t=document.getElementById('three');t.style.display='block';t.setAttribute('data-link-code','ABCD1234');t.textContent='ABCD-1234';" : ""}};
				async function tick(){const j=await (await fetch('/qr-modules')).json();
					if(j.done){document.body.innerHTML='<h1>Chats</h1><p>Your messages</p>';return;}
					if(j.n!==last){last=j.n;paint(j);}}
				tick();setInterval(tick,300);</script>`;
		case "frame":
			return `${head}<iframe src="/qr-canvas" width="${QR_SIDE + 40}" height="${QR_SIDE + 40}" style="border:0"></iframe>`;
		case "otherframe":
			return `${head}<iframe src="${otherBase}/qr-canvas" width="${QR_SIDE + 40}" height="${QR_SIDE + 40}" style="border:0"></iframe>`;
		case "otherimg":
			return `${head}<img width="${QR_SIDE}" height="${QR_SIDE}" src="${otherBase}/qr.svg?n=1">`;
	}
}

async function startFixture(): Promise<Fixture> {
	const posts: string[] = [];
	const gets: string[] = [];
	let frameOtherBase = "";
	const qr: QrState = { n: 1, expired: false, scanned: false, done: false };
	let ownBase = "";
	const readBody = (request: IncomingMessage) =>
		new Promise<URLSearchParams>((resolve) => {
			let body = "";
			request.on("data", (chunk) => (body += chunk));
			request.on("end", () => resolve(new URLSearchParams(body)));
		});
	const loginPage = (action: string, note = "") => `<!doctype html><title>Login</title>
		<form method="post" action="${action}">
			<input id="user" name="user" type="text" autocomplete="username">
			<input id="pass" name="pass" type="password" autocomplete="current-password">
			<button type="button" id="eye" onclick="document.getElementById('pass').type='text'">show</button>
			<button id="go" type="submit">Sign in</button>
		</form>${note}`;
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://fixture");
		const send = (status: number, headers: Record<string, string>, body: string) => {
			response.writeHead(status, { ...headers, connection: "close" });
			response.end(body);
		};
		const html = { "content-type": "text/html; charset=utf-8" };
		const signedIn = String(request.headers.cookie).includes("session=ok");
		if (request.method === "GET") gets.push(url.pathname);
		if (url.pathname === "/login" && request.method === "GET") {
			send(200, html, loginPage(url.search.includes("code") ? "/login?code=1" : "/login"));
			return;
		}
		if (url.pathname === "/login" && request.method === "POST") {
			const form = await readBody(request);
			posts.push(`login:${form.get("user")}`);
			const ok = form.get("user") === ACCOUNT && form.get("pass") === SECRET;
			if (!ok) {
				send(200, html, loginPage("/login", `<p id="note">Wrong login</p>`));
				return;
			}
			if (url.search.includes("code")) {
				send(302, { location: "/code", "set-cookie": "half=ok; Path=/; HttpOnly" }, "");
				return;
			}
			send(302, { location: "/home", "set-cookie": "session=ok; Path=/; HttpOnly" }, "");
			return;
		}
		if (url.pathname === "/code" && request.method === "GET") {
			send(200, html, `<!doctype html><title>Code</title><form method="post" action="/code">
				<input id="otp" name="otp" type="text" autocomplete="one-time-code"><button type="submit">Verify</button></form>`);
			return;
		}
		if (url.pathname === "/code" && request.method === "POST") {
			const form = await readBody(request);
			posts.push("code");
			if (form.get("otp") === CODE) send(302, { location: "/home", "set-cookie": "session=ok; Path=/; HttpOnly" }, "");
			else send(200, html, `<!doctype html><title>Code</title><form method="post" action="/code"><input name="otp" autocomplete="one-time-code"><button>Verify</button></form>`);
			return;
		}
		if (url.pathname === "/home") {
			if (!signedIn) {
				send(302, { location: "/login" }, "");
				return;
			}
			send(200, html, "<!doctype html><title>Home</title><h1>Welcome</h1>");
			return;
		}
		if (url.pathname === "/frame-same") {
			send(200, html, `<!doctype html><title>Frame</title><iframe src="/login" width="400" height="200"></iframe>`);
			return;
		}
		if (url.pathname === "/frame-other") {
			send(200, html, `<!doctype html><title>Frame</title><iframe src="${frameOtherBase}/login" width="400" height="200"></iframe>`);
			return;
		}
		if (url.pathname === "/set-frame-other" && url.searchParams.get("base")) {
			frameOtherBase = url.searchParams.get("base") ?? "";
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		const qrKind = /^\/qr-(canvas|logo|blue|orange|tight|dense|dark|img|svg|flow|password|frame|otherframe|otherimg|crowded|phone)$/.exec(url.pathname)?.[1];
		if (qrKind) {
			send(200, html, qrPage(qrKind as Parameters<typeof qrPage>[0], frameOtherBase, url.searchParams.get("mode") ?? ""));
			return;
		}
		if (url.pathname === "/qr-modules") {
			const rows = qrRows(ownBase, qr.n, url.searchParams.get("v") === "8" ? 8 : 3);
			send(200, { "content-type": "application/json" }, JSON.stringify({ n: qr.n, expired: qr.expired, scanned: qr.scanned, done: qr.done, rows, svg: qrSvg(rows) }));
			return;
		}
		if (url.pathname === "/qr.svg") {
			send(200, { "content-type": "image/svg+xml" }, qrSvg(qrRows(ownBase, qr.n)));
			return;
		}
		if (url.pathname === "/qr-rotate" || url.pathname === "/qr-refresh") {
			qr.n += 1;
			qr.expired = false;
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		if (url.pathname === "/qr-expire") {
			qr.expired = true;
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		if (url.pathname === "/qr-scan") {
			qr.scanned = true;
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		if (url.pathname === "/qr-finish") {
			qr.done = true;
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		if (url.pathname === "/qr-reset") {
			Object.assign(qr, { n: 1, expired: false, scanned: false, done: false });
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		if (url.pathname === "/qr-complete") {
			send(302, { location: "/home", "set-cookie": "session=ok; Path=/; HttpOnly" }, "");
			return;
		}
		if (url.pathname === "/clear") {
			send(200, { "content-type": "text/plain", "set-cookie": "session=; Path=/; Max-Age=0" }, "cleared");
			return;
		}
		send(404, { "content-type": "text/plain" }, "not found");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("test server did not expose a TCP address");
	ownBase = `http://127.0.0.1:${address.port}`;
	return {
		server,
		base: ownBase,
		posts,
		gets,
		qr,
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
}

// Every way an agent could try to read the page while a card is open.
const READ_BACK_ATTEMPTS = [
	["get", { property: "value", ref: "e1" }],
	["get", { property: "text" }],
	["snapshot", {}],
	["act", { ref: "e1", action: "click" }],
	["click", { ref: "e1" }],
	["fill", { ref: "e1", value: "x" }],
	["screenshot", {}],
	["console", {}],
	["errors", {}],
	["network-start", {}],
	["network-list", {}],
	["frame", {}],
	["dialog", {}],
	["devtools-open", {}],
	["wait", { text: "Wrong login" }],
	["wait", { fn: "document.querySelector('#pass').value" }],
] as const;

type SignInResult = { pending?: boolean; outcome?: string; reason?: string };

async function run(): Promise<void> {
	await app.whenReady();
	const main = await startFixture();
	const other = await startFixture();
	await fetch(`${main.base}/set-frame-other?base=${encodeURIComponent(other.base)}`);

	const window = new BrowserWindow({ show: true, width: 800, height: 600 });
	await window.loadURL("data:text/html,<title>AO sign-in integration host</title>");

	// A cipher that is not secret at all: the point is that the file holds
	// something that is not the password in the clear.
	const cipher = {
		encrypt: (value: string) => Buffer.from(value.split("").reverse().join(""), "utf8").toString("base64"),
		decrypt: (value: string) => Buffer.from(value, "base64").toString("utf8").split("").reverse().join(""),
	};
	const loginsFile = path.join(workRoot, "browser-logins.json");
	const store = createBrowserLoginStore({ filePath: loginsFile, cipher: () => cipher as never });
	const published: BrowserSignInState[] = [];
	const opened: string[] = [];
	const projects: Record<string, { id: string; name: string }> = {
		"session-a": { id: "project-alpha", name: "Alpha" },
		"session-b": { id: "project-beta", name: "Beta" },
	};
	let clockSkew = 0;
	const signIn = createBrowserSignIn({
		store,
		lookupProject: async (sessionId) => projects[sessionId],
		publish: (state) => published.push(JSON.parse(JSON.stringify(state)) as BrowserSignInState),
		openBrowserPanel: (sessionId) => opened.push(sessionId),
		ownerPresent: () => true,
		// The tests skew this clock to prove that a permission expires after ten minutes.
		now: () => Date.now() + clockSkew,
		// The made-up phone page is on this machine; the adapter is the real one for the messenger's own address.
		codeRouteFor: (origin) => (origin === main.base ? codeRouteFor(WHATSAPP_ORIGIN) : null),
	});

	const views: Record<string, WebContentsView> = {};
	let lastView: WebContentsView | undefined;
	const TrackedView = function (options: ConstructorParameters<typeof WebContentsView>[0]) {
		lastView = new WebContentsView(options);
		return lastView;
	} as unknown as typeof WebContentsView;

	const runtimeCalls: string[] = [];
	const runtime = {
		runAction: async (sessionId: string, action: string, args: Record<string, unknown>) => {
			runtimeCalls.push(action);
			if (action === "open") {
				await (views[sessionId] ?? lastView)!.webContents.loadURL(String(args.url));
				if (lastView && !views[sessionId]) views[sessionId] = lastView;
				return {};
			}
			if (action === "tab-select") return {};
			if (action === "snapshot") return { snapshot: "- document" };
			// Any other action reaching here means the page could be read.
			return {};
		},
		closeSession: async () => undefined,
		dispose: async () => undefined,
	} as unknown as AgentBrowserRuntime;

	const preloadPath = path.join(workRoot, "empty-preload.cjs");
	writeFileSync(preloadPath, "");
	const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
	const host = createBrowserViewHost({
		mainWindow: {
			contentView: window.contentView,
			getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
		} as never,
		shellWebContents: {
			id: 1, getZoomFactor: () => 1, focus: () => undefined, send: () => undefined, on: () => undefined,
		} as never,
		ipcMain: {
			handle: (channel: string, handler: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, handler),
			on: () => undefined,
			removeHandler: () => undefined,
			off: () => undefined,
		} as never,
		shell: { openExternal: async () => undefined },
		WebContentsView: TrackedView,
		annotatePreloadPath: preloadPath,
		rendererOrigin: "http://127.0.0.1:1",
		agentBrowserRuntime: runtime,
		browserSignIn: signIn,
		resolveSessionProject: async (sessionId: string) => projects[sessionId],
	});

	const execute = (sessionId: string, action: string, args: Record<string, unknown> = {}) =>
		host.execute(sessionId, action, args) as Promise<Record<string, unknown>>;
	const pass = (name: string) => process.stdout.write(`browser sign-in integration: ${name} passed\n`);
	const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
	const until = async <T>(read: () => T | undefined | false, what: string, timeoutMs = 15_000): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = read();
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(25);
		}
	};
	const expectCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
		try {
			await promise;
		} catch (error) {
			assert.equal((error as { code?: string }).code, code, `expected ${code}, got ${String(error)}`);
			return;
		}
		throw new Error(`expected ${code}, but the command succeeded`);
	};
	const contentsOf = (sessionId: string) => {
		const view = views[sessionId];
		if (!view) throw new Error(`no view for ${sessionId}`);
		return view.webContents;
	};
	const open = async (sessionId: string, url: string) => {
		await execute(sessionId, "open", { url });
		// The first open of a session creates its view.
		if (!views[sessionId] && lastView) views[sessionId] = lastView;
	};
	const logout = async (sessionId: string, base: string) => {
		await contentsOf(sessionId).session.clearStorageData();
		await open(sessionId, `${base}/login`);
	};
	/** What an agent's `ao browser sign-in` does: poll until it is not pending. */
	const agentSignIn = async (sessionId: string, args: Record<string, unknown> = {}): Promise<SignInResult> => {
		for (;;) {
			const result = (await execute(sessionId, "sign-in", { waitMs: 1_000, ...args })) as SignInResult;
			if (!result.pending) return result;
		}
	};
	const card = (sessionId: string) => signIn.state().cards.find((item) => item.sessionId === sessionId);
	/** What the owner does: wait for the card, then answer it the way the card does. */
	const ownerAnswers = async (sessionId: string, answer: (id: string) => Parameters<typeof signIn.answer>[0]) => {
		const open = await until(() => card(sessionId), "a sign-in card");
		await sleep(400); // the card refuses an answer that comes before a person could have read it
		await signIn.answer(answer(open.id));
	};
	/** What an agent's `ao browser sign-in ask-code` / `enter-code` do: poll until it is not pending. */
	const agentCode = async (sessionId: string, step: "code-ask" | "code-enter", args: Record<string, unknown> = {}): Promise<SignInResult> => {
		for (;;) {
			const result = (await execute(sessionId, "sign-in", { step, waitMs: 1_000, ...args })) as SignInResult;
			if (!result.pending) return result;
		}
	};
	/** Signs in with the typed password up to the page that asks for a one-time code. */
	const reachCodeStep = async (sessionId: string) => {
		clockSkew += 61_000; // a minute passes: the per-minute request limit starts again
		await logout(sessionId, other.base);
		await open(sessionId, `${other.base}/login?code=1`);
		const first = agentSignIn(sessionId);
		await ownerAnswers(sessionId, (id) => ({ id, action: "submit", account: ACCOUNT, password: SECRET, save: true, auto: false }));
		assert.deepEqual(await first, { outcome: "needs_code" });
		assert.match(contentsOf(sessionId).getURL(), /\/code$/);
	};
	const codePosts = () => other.posts.filter((entry) => entry === "code").length;
	const tabSealed = async (sessionId: string): Promise<boolean> => {
		const before = runtimeCalls.length;
		try {
			await execute(sessionId, "snapshot");
		} catch (error) {
			if ((error as { code?: string }).code === "BROWSER_TAB_SEALED") return true;
			throw error;
		}
		return runtimeCalls.length === before;
	};
	const dumpOf = (value: unknown) => JSON.stringify(value);

	try {
		// 1. A first sign-in: typed on the card, saved, signed in, and never seen by the agent.
		await open("session-a", `${main.base}/login`);
		const first = agentSignIn("session-a");
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", account: ACCOUNT, password: SECRET, save: true, auto: false }));
		assert.deepEqual(await first, { outcome: "signed_in" });
		assert.match(contentsOf("session-a").getURL(), /\/home$/);
		assert.equal(store.list().length, 1, "the login was saved");
		assert.equal(await tabSealed("session-a"), false, "the tab is readable again after the page moved on");
		assert.equal(dumpOf(published).includes(SECRET), false, "no card state ever carried the password");
		assert.equal(readFileSync(loginsFile, "utf8").includes(SECRET), false, "the file does not hold the password in the clear");
		pass("typed sign-in, saved");

		// 2. A saved login: one click, no typing. The card shows site and account only.
		await logout("session-a", main.base);
		const second = agentSignIn("session-a");
		const savedCard = await until(() => card("session-a"), "the saved login card");
		assert.equal(savedCard.kind, "saved");
		assert.deepEqual(savedCard.accounts.map((item) => item.account), [ACCOUNT]);
		assert.equal(dumpOf(savedCard).includes(SECRET), false);
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", loginId: savedCard.accounts[0]!.id, auto: true }));
		assert.deepEqual(await second, { outcome: "signed_in" });
		pass("saved login");

		// 3. By itself: in this project, on this exact origin, no card. Another project still asks.
		await logout("session-a", main.base);
		const publishedBefore = published.length;
		assert.deepEqual(await agentSignIn("session-a"), { outcome: "signed_in" });
		assert.equal(published.slice(publishedBefore).some((state) => state.cards.length > 0), false, "no card for a login that signs in by itself");
		assert.ok(signIn.state().notices.some((notice) => notice.host === "127.0.0.1"), "the chat shows a small 'signed in' line");
		await open("session-b", `${main.base}/login`);
		const otherProject = agentSignIn("session-b");
		await until(() => card("session-b"), "a card in the other project");
		await ownerAnswers("session-b", (id) => ({ id, action: "decline" }));
		assert.deepEqual(await otherProject, { outcome: "declined" });
		pass("by itself, per project");

		// 4. Another origin (another port) does not get the saved login.
		await open("session-a", `${other.base}/login`);
		const crossOrigin = agentSignIn("session-a");
		const typedCard = await until(() => card("session-a"), "a first-time card on the other origin");
		assert.equal(typedCard.kind, "password", "a saved login works only on its exact origin");
		assert.equal(typedCard.accounts.length, 0);

		// 5. Read-back attempts while the card is open: every one is refused and none reaches the page.
		const callsBefore = runtimeCalls.length;
		for (const [action, args] of READ_BACK_ATTEMPTS) {
			await expectCode(execute("session-a", action, { ...args }), "BROWSER_TAB_SEALED");
		}
		assert.equal(runtimeCalls.length, callsBefore, "no read-back command reached the page");
		// An agent cannot answer, open or change the card with its own arguments.
		const stillPending = (await execute("session-a", "sign-in", { waitMs: 1_000, password: SECRET, account: ACCOUNT, answer: "submit", save: true, auto: true })) as SignInResult;
		assert.equal(stillPending.pending, true, "the agent's arguments did not answer the card");
		assert.equal(card("session-a")?.id, typedCard.id);
		assert.equal(store.list().length, 1, "no login was saved by the agent");
		pass("read-back attempts refused while a card is open");

		// 6. Wrong password: reported once, never retried, the field is cleared and the next card says so.
		const attemptsBefore = other.posts.length;
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", account: ACCOUNT, password: WRONG, save: true, auto: true }));
		const wrong = await crossOrigin;
		assert.equal(wrong.outcome, "wrong_password");
		assert.equal(other.posts.length - attemptsBefore, 1, "the site was tried exactly once");
		const afterWrong = await contentsOf("session-a").executeJavaScript(
			`(() => { const p = document.getElementById('pass'); return p ? [p.value, p.type] : null })()`,
			true,
		);
		assert.deepEqual(afterWrong, ["", "password"], "the typed password is gone from the page");
		assert.equal(dumpOf(published).includes(WRONG), false);
		const again = agentSignIn("session-a");
		const retryCard = await until(() => card("session-a"), "the card after a wrong password");
		assert.equal(retryCard.error, "wrong_password");
		assert.equal(retryCard.kind, "password");
		await ownerAnswers("session-a", (id) => ({ id, action: "decline" }));
		assert.deepEqual(await again, { outcome: "declined" });
		pass("wrong password");

		// 7. The sign-in code from email, allowed once: entered once, never saved, never reused.
		await reachCodeStep("session-a");
		const allowOnce = agentCode("session-a", "code-ask");
		const askCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the code permission card");
		assert.equal(askCard.code?.phase, "ask");
		assert.equal(askCard.code?.canAlways, true);
		assert.equal(dumpOf(askCard).includes(SECRET), false);
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" }, "nothing is entered before the owner allowed it");
		assert.equal(codePosts(), 0);
		await sleep(400);
		await signIn.answer({ id: askCard.id, action: "code-allow" });
		assert.deepEqual(await allowOnce, { outcome: "code_allowed" });
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE }), { outcome: "signed_in" });
		assert.equal(codePosts(), 1);
		assert.match(contentsOf("session-a").getURL(), /\/home$/);
		assert.equal(store.codeEmailAllowed(other.base, "project-alpha"), false, "allow once leaves nothing behind");
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" }, "a second use of one permission");
		assert.equal(codePosts(), 1);
		assert.equal(readFileSync(loginsFile, "utf8").includes(CODE), false, "a one-time code is never saved");
		assert.equal(dumpOf(published).includes(CODE), false, "no state ever carried the code");
		const kinds = signIn.state().notices.filter((item) => item.sessionId === "session-a").map((item) => item.kind);
		assert.ok(kinds.includes("details_sent") && kinds.includes("code_entered"), "the chat gets a line for each step");
		pass("code from email, allow once");

		// 8. Always allow for this site: remembered for this exact site and project, then no card at all.
		await reachCodeStep("session-a");
		const always = agentCode("session-a", "code-ask");
		const alwaysCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card for always");
		await sleep(400);
		await signIn.answer({ id: alwaysCard.id, action: "code-allow", always: true });
		assert.deepEqual(await always, { outcome: "code_allowed" });
		assert.equal(store.codeEmailAllowed(other.base, "project-alpha"), true);
		assert.equal(store.codeEmailAllowed(other.base, "project-beta"), false, "another project is not allowed");
		assert.equal(store.codeEmailAllowed(main.base, "project-alpha"), false, "another site is not allowed");
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE }), { outcome: "signed_in" });
		await reachCodeStep("session-a");
		assert.deepEqual(await agentCode("session-a", "code-ask"), { outcome: "code_allowed" }, "no card the next time");
		assert.equal(card("session-a"), undefined, "no card was shown");
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE }), { outcome: "signed_in" });
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" }, "still one use per ask");
		store.removeCodeEmail(other.base, "project-alpha");
		pass("code from email, always");

		// 9. Deny: nothing is entered.
		await reachCodeStep("session-a");
		const deny = agentCode("session-a", "code-ask");
		const denyCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card to deny");
		await sleep(400);
		await signIn.answer({ id: denyCard.id, action: "decline" });
		assert.deepEqual(await deny, { outcome: "declined" });
		const before = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" });
		assert.equal(codePosts(), before);
		pass("code from email, deny");

		// 10. No email access: the owner types the code on the same card.
		await reachCodeStep("session-a");
		const noEmail = agentCode("session-a", "code-ask", { noEmail: true });
		const selfCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card to type on");
		assert.equal(selfCard.code?.phase, "self");
		assert.equal(selfCard.code?.fallback, "no_email");
		await sleep(400);
		await signIn.answer({ id: selfCard.id, action: "code", code: CODE });
		assert.deepEqual(await noEmail, { outcome: "signed_in" });
		pass("code from email, no email access");

		// 11. The agent finds no code: the card falls back to the field.
		await reachCodeStep("session-a");
		const found = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		assert.deepEqual(await found, { outcome: "code_allowed" });
		const notFound = agentCode("session-a", "code-enter", { notFound: true });
		const fallbackCard = await until(() => {
			const open = signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code");
			return open?.code?.phase === "self" ? open : undefined;
		}, "the fallback field");
		assert.equal(fallbackCard.code?.fallback, "no_code");
		await sleep(2_500); // the agent's command polls again meanwhile: the card and the permission stay
		await signIn.answer({ id: fallbackCard.id, action: "code", code: CODE });
		assert.deepEqual(await notFound, { outcome: "signed_in" });
		pass("code from email, no code found");

		// 12. A wrong code uses up the permission, and a code is never reused.
		await reachCodeStep("session-a");
		const wrongAsk = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		await wrongAsk;
		const wrongBefore = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: "000000" }), { outcome: "wrong_code" });
		assert.equal(codePosts(), wrongBefore + 1);
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" });
		assert.equal(codePosts(), wrongBefore + 1, "the second try was not posted");
		pass("code from email, wrong code");

		// 13. An expired permission (more than ten minutes) enters nothing.
		await reachCodeStep("session-a");
		const expiring = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		await expiring;
		clockSkew += 11 * 60_000;
		const expiredBefore = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "expired" });
		assert.equal(codePosts(), expiredBefore);
		pass("code from email, expired");

		// 14. A navigation while the card is open, or after allowing, takes the permission away.
		await reachCodeStep("session-a");
		const asking = agentCode("session-a", "code-ask");
		await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card before the navigation");
		await open("session-a", `${other.base}/login`);
		assert.notEqual((await asking).outcome, "code_allowed");
		assert.equal(card("session-a"), undefined, "the card is gone");
		await reachCodeStep("session-a");
		const allowedThenMoved = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		await allowedThenMoved;
		await open("session-a", `${other.base}/login`);
		const movedBefore = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" });
		assert.equal(codePosts(), movedBefore);
		pass("code from email, navigation");

		// 8. A navigation while the card is open cancels the request.
		await logout("session-a", other.base);
		const navigated = agentSignIn("session-a");
		await until(() => card("session-a"), "a card before the navigation");
		await open("session-a", `${other.base}/code`);
		const navResult = await navigated;
		assert.equal(navResult.outcome, "needs_browser");
		assert.equal(card("session-a"), undefined, "the card is gone");
		assert.equal(await tabSealed("session-a"), false, "an unfilled tab is readable again");
		pass("navigation during the card");

		// 9. A login form in a frame of another origin is never filled.
		await open("session-a", `${main.base}/frame-other`);
		const postsBefore = other.posts.length;
		const frameResult = await agentSignIn("session-a");
		assert.equal(frameResult.outcome, "needs_browser");
		assert.equal(other.posts.length, postsBefore, "nothing was posted to the other origin");
		assert.equal(card("session-a"), undefined);
		pass("frame of another origin");

		// 10. A login form in a frame of the same origin is filled.
		await contentsOf("session-a").session.clearStorageData();
		await open("session-a", `${main.base}/frame-same`);
		const sameFrame = agentSignIn("session-a");
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", account: ACCOUNT, password: SECRET, save: false, auto: false }));
		assert.deepEqual(await sameFrame, { outcome: "signed_in" });
		pass("frame of the same origin");

		// 11. The panel opens for the owner from the card, and only a card does that.
		// No saved login may sign in by itself here, or there would be no card to answer.
		for (const login of store.list()) store.update({ id: login.id, removeAutoProjectIds: login.autoProjects.map((project) => project.id) });
		await logout("session-a", main.base);
		await contentsOf("session-a").session.clearStorageData();
		const opening = agentSignIn("session-a");
		await ownerAnswers("session-a", (id) => ({ id, action: "open-browser" }));
		assert.deepEqual(opened, ["session-a"]);
		await ownerAnswers("session-a", (id) => ({ id, action: "decline" }));
		await opening;
		pass("owner opens the Browser panel");

		// 15. Signing in with a QR code. The pages are made up; the view is never shown, which is how the
		// Browser panel is when it is closed. The picture on the card must decode to the page's own
		// code, and the code's text must never leave this process in any state, answer or file.
		const qrCardOf = (sessionId: string) => card(sessionId)?.kind === "qr" ? card(sessionId) : undefined;
		const readyCard = (sessionId: string) => {
			const found = qrCardOf(sessionId);
			return found?.qr?.status === "ready" && found.qr.image ? found : undefined;
		};
		const decodeCard = (image: string): { text: string; side: number } => {
			const picture = nativeImage.createFromDataURL(image);
			const { width, height } = picture.getSize();
			const bgra = picture.toBitmap();
			const rgba = new Uint8ClampedArray(bgra.length);
			for (let i = 0; i < bgra.length; i += 4) {
				rgba[i] = bgra[i + 2]!;
				rgba[i + 1] = bgra[i + 1]!;
				rgba[i + 2] = bgra[i]!;
				rgba[i + 3] = 255;
			}
			const found = jsQR(rgba, width, height, { inversionAttempts: "dontInvert" });
			assert.ok(found, "the picture on the card decodes to a code");
			return { text: found.data, side: Math.min(width, height) };
		};
		const qrStart = async (page: string, base: Fixture = main) => {
			clockSkew += 61_000; // the per-minute request limit starts again
			await fetch(`${base.base}/qr-reset`);
			await open("session-a", `${main.base}${page}`);
			return agentSignIn("session-a");
		};
		const everyQrState = () => published.flatMap((state) => state.cards).filter((item) => item.kind === "qr");
		const noOldPicture = () => {
			for (const item of everyQrState()) {
				if (item.qr && item.qr.status !== "ready") assert.equal(item.qr.image, undefined, `a ${item.qr.status} card carries no picture`);
			}
		};
		const declineQr = async (sessionId: string, running: Promise<SignInResult>) => {
			await ownerAnswers(sessionId, (id) => ({ id, action: "decline" }));
			return running;
		};
		const qrBefore = published.length;

		// The same code on a canvas, in an image, in an inline svg and with a logo in the middle. The
		// view is hidden (never shown) for some and explicitly hidden after having been shown for the others.
		const pageKinds = ["canvas", "img", "svg", "logo", "blue", "orange", "tight", "dense", "dark"] as const;
		for (const [index, kind] of pageKinds.entries()) {
			await fetch(`${main.base}/qr-reset`);
			clockSkew += 61_000;
			await open("session-a", `${main.base}/qr-${kind}`);
			const view = views["session-a"]!;
			if (index % 2 === 1) {
				view.setVisible(true);
				await sleep(150);
				view.setVisible(false);
			}
			const running = agentSignIn("session-a");
			const shown = await until(() => readyCard("session-a"), `a QR card for the ${kind} page`);
			assert.equal(shown.origin, main.base, "the card names the page's exact origin");
			assert.ok(shown.qr!.image!.startsWith("data:image/png;base64,"));
			const decoded = decodeCard(shown.qr!.image!);
			assert.equal(decoded.text, qrPayload(main.base, 1), `the ${kind} picture on the card is the page's code`);
			assert.ok(decoded.side >= 240, `the picture is at least 240 px wide (${decoded.side})`);
			assert.equal(await tabSealed("session-a"), true, "the tab is sealed while the code card is open");
			assert.deepEqual(await declineQr("session-a", running), { outcome: "declined" });
			assert.equal(card("session-a"), undefined);
			pass(`QR code on a ${kind}`);
		}

		// Every read-back attempt is refused while the code card is open, and the agent hears nothing of the code.
		{
			await fetch(`${main.base}/qr-reset`);
			clockSkew += 61_000;
			await open("session-a", `${main.base}/qr-canvas`);
			const running = agentSignIn("session-a");
			await until(() => readyCard("session-a"), "a QR card to read at");
			const callsBefore = runtimeCalls.length;
			for (const [action, args] of READ_BACK_ATTEMPTS) {
				await expectCode(execute("session-a", action, { ...args }), "BROWSER_TAB_SEALED");
			}
			await expectCode(execute("session-a", "open", { url: `${main.base}/home` }), "BROWSER_TAB_SEALED").catch(() => undefined);
			assert.equal(runtimeCalls.length, callsBefore, "no read-back command reached the page");
			const result = await declineQr("session-a", running);
			assert.deepEqual(result, { outcome: "declined" });
			assert.equal(dumpOf(result).includes("data:image"), false, "no picture in what the agent gets back");
			pass("QR code, every read-back refused");
		}

		// A code that rotates is followed, a code that expired behind a layer is never shown, and the page's own button gives a new one.
		{
			const running = qrStart("/qr-flow");
			const first = await until(() => readyCard("session-a"), "the first code");
			assert.equal(decodeCard(first.qr!.image!).text, qrPayload(main.base, 1));
			await fetch(`${main.base}/qr-rotate`);
			const rotated = await until(() => {
				const found = readyCard("session-a");
				return found && found.qr!.image !== first.qr!.image ? found : undefined;
			}, "the new code");
			assert.equal(decodeCard(rotated.qr!.image!).text, qrPayload(main.base, 2), "the card follows the page's rotating code");
			await fetch(`${main.base}/qr-expire`);
			const gone = await until(() => {
				const found = qrCardOf("session-a");
				return found?.qr?.status === "refreshing" ? found : undefined;
			}, "the card to stop showing the expired code");
			assert.equal(gone.qr!.image, undefined, "an expired code is never shown");
			assert.equal(gone.qr!.canRefresh, true, "the page has its own button, so the card offers New code");
			await ownerAnswers("session-a", (id) => ({ id, action: "qr-refresh" }));
			const fresh = await until(() => readyCard("session-a"), "a new code after the button");
			assert.equal(decodeCard(fresh.qr!.image!).text, qrPayload(main.base, 3), "the page's own button gave a new code");
			noOldPicture();
			assert.deepEqual(await declineQr("session-a", running), { outcome: "declined" });
			pass("QR code that rotates and expires");
		}

		// The page asks for a step on the phone after the scan: the card stays, shows the number, and ends only when the page moves on.
		{
			const running = qrStart("/qr-flow");
			await until(() => readyCard("session-a"), "a code to scan");
			await fetch(`${main.base}/qr-scan`);
			const confirm = await until(() => {
				const found = qrCardOf("session-a");
				return found?.qr?.status === "confirm" ? found : undefined;
			}, "the confirmation step");
			assert.equal(confirm.qr!.pageCode, "47", "the number the page shows is on the card");
			assert.equal(confirm.qr!.image, undefined);
			await sleep(7_500); // longer than the time a vanished code needs to count as signed in
			assert.equal(qrCardOf("session-a")?.qr?.status, "confirm", "a confirmation step does not end the card too early");
			await fetch(`${main.base}/qr-finish`);
			assert.deepEqual(await running, { outcome: "signed_in" });
			assert.equal(card("session-a"), undefined, "the card is gone by itself");
			assert.match(contentsOf("session-a").getURL(), /\/home$/);
			assert.equal(await tabSealed("session-a"), false, "the tab is readable again after signing in");
			pass("QR code, confirmation step, signed in by itself");
		}

		// A code in a frame of the same origin is shown; a code of another origin (frame or image) is never read.
		{
			const running = qrStart("/qr-frame");
			const shown = await until(() => readyCard("session-a"), "the code in a frame of the same origin");
			assert.equal(decodeCard(shown.qr!.image!).text, qrPayload(main.base, 1));
			assert.deepEqual(await declineQr("session-a", running), { outcome: "declined" });
			pass("QR code in a frame of the same origin");
		}
		for (const page of ["/qr-otherframe", "/qr-otherimg"]) {
			const before = published.length;
			const result = await qrStart(page);
			assert.equal(result.outcome, "needs_browser", `${page}: a code of another origin is not offered`);
			assert.equal(published.slice(before).some((state) => state.cards.some((item) => item.kind === "qr")), false, `${page}: no card for a code of another origin`);
			assert.equal(card("session-a"), undefined);
		}
		pass("QR code of another origin refused");

		// A page with a password and a code: a password card with "Use a QR code", and the other way round.
		{
			const running = qrStart("/qr-password");
			const asked = await until(() => card("session-a"), "the card for a page with both");
			// A login saved earlier for this origin makes it a saved card; either way the page's code is offered.
			assert.ok(asked.kind === "password" || asked.kind === "saved");
			assert.equal(asked.qrAvailable, true, "the password card offers the QR code");
			await ownerAnswers("session-a", (id) => ({ id, action: "use-qr" }));
			const code = await until(() => readyCard("session-a"), "the code card after Use a QR code");
			assert.equal(code.qr!.passwordAvailable, true, "the code card offers the password");
			assert.equal(decodeCard(code.qr!.image!).text, qrPayload(main.base, 1));
			await ownerAnswers("session-a", (id) => ({ id, action: "use-password" }));
			await until(() => (card("session-a")?.kind === asked.kind ? card("session-a") : undefined), "the password card again");
			assert.deepEqual(await declineQr("session-a", running), { outcome: "declined" });
			pass("password and QR code on one page");
		}

		// The tab is on the Temporary profile: the card says so, and the choice settles the card so the owner can switch.
		{
			const running = qrStart("/qr-canvas");
			const shown = await until(() => readyCard("session-a"), "a code card on the Temporary profile");
			assert.equal(typeof shown.qr!.temporary, "boolean");
			if (shown.qr!.temporary) {
				await ownerAnswers("session-a", (id) => ({ id, action: "choose-profile" }));
				assert.deepEqual(await running, { outcome: "needs_browser", reason: "choose_profile" });
				assert.ok(opened.length >= 2, "the Browser panel was opened for the owner");
			} else {
				await declineQr("session-a", running);
			}
			pass("QR code on a Temporary profile");
		}

		// The page does not show a code after "Use a code instead": the card stays, with the error, and never says signed_in.
		// The phone number goes only into the page's field, is gone from it afterwards, and is in no state.
		const PHONE_NUMBER = "+31 6 98765432";
		const phoneField = () => contentsOf("session-a").executeJavaScript("document.getElementById('phone') ? document.getElementById('phone').value : 'no field'") as Promise<string>;
		const answerNow = (id: string, answer: Record<string, unknown>) => signIn.answer({ id, ...answer } as never);
		{
			const running = qrStart("/qr-phone?mode=nocode");
			let settled: unknown;
			void running.then((value) => (settled = value));
			const shown = await until(() => readyCard("session-a"), "a code card with the phone route");
			assert.equal(shown.qr!.codeRoute, true, "the page offers the phone route");
			await sleep(400);
			await answerNow(shown.id, { action: "qr-use-code" });
			await answerNow(shown.id, { action: "qr-phone", phone: PHONE_NUMBER });
			const failed = await until(() => (qrCardOf("session-a")?.qr?.routeError ? qrCardOf("session-a") : undefined), "the failure", 40_000);
			assert.equal(failed.qr!.route, "phone");
			await sleep(8_000); // longer than a vanished code needs to count as signed in
			assert.equal(settled, undefined, "the agent was not told it is signed in");
			assert.equal(qrCardOf("session-a")?.qr?.routeError, "failed", "the card is still there with its error");
			assert.equal(await phoneField(), "", "the number is gone from the page's field");
			assert.equal(dumpOf(published).includes("98765432"), false, "the number is in no state");
			await answerNow(failed.id, { action: "open-browser" });
			assert.deepEqual(await declineQr("session-a", running), { outcome: "declined" });
			pass("QR code, phone route that fails never says signed_in");
		}
		{
			const running = qrStart("/qr-phone?mode=code");
			const shown = await until(() => readyCard("session-a"), "a code card with the phone route");
			await sleep(400);
			await answerNow(shown.id, { action: "qr-use-code" });
			await answerNow(shown.id, { action: "qr-phone", phone: PHONE_NUMBER });
			const withCode = await until(() => (qrCardOf("session-a")?.qr?.route === "code" ? qrCardOf("session-a") : undefined), "the 8-character code");
			assert.equal(withCode.qr!.pairingCode, "ABCD-1234");
			assert.equal(await phoneField(), "", "the number is gone from the page's field");
			assert.equal(dumpOf(published).includes("98765432"), false, "the number is in no state");
			// After the code was typed on the phone the page goes on to the chats in place, with no navigation.
			const urlBefore = contentsOf("session-a").getURL();
			await fetch(`${main.base}/qr-finish`);
			assert.deepEqual(await running, { outcome: "signed_in" });
			assert.equal(contentsOf("session-a").getURL(), urlBefore, "the page changed in place");
			assert.equal(card("session-a"), undefined, "the card is gone by itself");
			pass("QR code, phone route shows the 8-character code, then signs in by itself");
		}
		{
			// "Not now" is taken while the phone route is still working, and nothing is pressed after it.
			const running = qrStart("/qr-phone?mode=nocode");
			const shown = await until(() => readyCard("session-a"), "a code card to cancel");
			await sleep(400);
			await answerNow(shown.id, { action: "qr-use-code" });
			await answerNow(shown.id, { action: "qr-phone", phone: PHONE_NUMBER });
			await answerNow(shown.id, { action: "decline" });
			assert.deepEqual(await running, { outcome: "declined" });
			await sleep(1_500);
			assert.equal(card("session-a"), undefined);
			assert.equal(await phoneField(), "", "nothing stays typed in the page");
			assert.equal(await tabSealed("session-a"), false, "the tab is readable again");
			pass("QR code, Not now while the phone route runs");
		}

		// Big pictures that are not the code, all larger than it, do not hide it.
		{
			const running = qrStart("/qr-crowded");
			const shown = await until(() => readyCard("session-a"), "the code among big pictures");
			assert.equal(decodeCard(shown.qr!.image!).text, qrPayload(main.base, 1));
			assert.deepEqual(await declineQr("session-a", running), { outcome: "declined" });
			pass("QR code among larger pictures");
		}

		// The code's text never reached a state the owner's window gets, an agent answer, or a file.
		{
			const everything = dumpOf(published.slice(qrBefore));
			for (const base of [main.base, other.base]) {
				for (let n = 1; n <= 8; n += 1) assert.equal(everything.includes(qrPayload(base, n)), false, "no published state held the code's text");
			}
			noOldPicture();
			const walk = (folder: string): string[] =>
				readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
					const full = path.join(folder, entry.name);
					return entry.isDirectory() ? walk(full) : [full];
				});
			for (const file of walk(workRoot)) {
				let content = "";
				try {
					content = readFileSync(file, "latin1");
				} catch {
					continue; // a locked browser file cannot hold something we wrote
				}
				for (const base of [main.base, other.base]) {
					for (let n = 1; n <= 8; n += 1) assert.equal(content.includes(qrPayload(base, n)), false, `${path.basename(file)} holds a code's text`);
				}
			}
			pass("QR code never stored or published");
		}

		// Nothing in what an agent got back, or in any state, ever held a secret.
		assert.equal(dumpOf(published).includes(SECRET) || dumpOf(published).includes(CODE), false);
		const leftovers = readdirSync(workRoot).filter((name) => name.endsWith(".json"));
		for (const name of leftovers) {
			const content = readFileSync(path.join(workRoot, name), "utf8");
			assert.equal(content.includes(SECRET), false, `${name} holds the password in the clear`);
		}

		process.stdout.write("browser sign-in integration passed\n");
	} finally {
		host.destroyAll();
		signIn.dispose();
		void host.dispose().catch(() => undefined);
		window.destroy();
		main.close();
		other.close();
	}
}

function reportIntegrationResult(code: number): void {
	// The outer runner ends the process tree once it reads this line.
	process.stdout.write(`AO_BROWSER_SIGNIN_RESULT:${code}\n`);
}

mkdirSync(workRoot, { recursive: true });
void run().then(
	() => reportIntegrationResult(0),
	(error) => {
		console.error(error);
		reportIntegrationResult(1);
	},
);
