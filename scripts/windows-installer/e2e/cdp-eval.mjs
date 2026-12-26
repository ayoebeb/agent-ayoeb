// Runs one JavaScript expression inside the Ayo window (its shell page) through the
// Chromium DevTools port, for the installer end-to-end test only. The app must have
// been started with --remote-debugging-port=<port> --remote-allow-origins=*.
//
//   node cdp-eval.mjs <port> "<expression>"
//
// Prints the value as JSON. Exit 0 = value returned, 1 = the expression threw,
// 3 = no Ayo window with the `window.ao` bridge was found.
const [port, expression] = process.argv.slice(2);
if (!port || !expression) {
	console.error('usage: node cdp-eval.mjs <port> "<expression>"');
	process.exit(2);
}

function evaluate(wsUrl, expr) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const timer = setTimeout(() => {
			ws.close();
			reject(new Error("devtools timeout"));
		}, 30_000);
		ws.onopen = () =>
			ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true, returnByValue: true } }));
		ws.onmessage = (message) => {
			const data = JSON.parse(String(message.data));
			if (data.id !== 1) return;
			clearTimeout(timer);
			ws.close();
			resolve(data.result);
		};
		ws.onerror = () => {
			clearTimeout(timer);
			reject(new Error("devtools connection failed"));
		};
	});
}

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
for (const target of targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl)) {
	const probe = await evaluate(target.webSocketDebuggerUrl, "typeof window.ao === 'object' && window.ao !== null && !!window.ao.updates");
	if (probe?.result?.value !== true) continue;
	const out = await evaluate(target.webSocketDebuggerUrl, expression);
	if (out.exceptionDetails) {
		console.error(JSON.stringify(out.exceptionDetails));
		process.exit(1);
	}
	console.log(JSON.stringify(out.result?.value ?? null));
	process.exit(0);
}
console.error(`no Ayo window with window.ao on port ${port}; pages: ${targets.map((t) => t.type + ":" + t.url).join(" | ")}`);
process.exit(3);
