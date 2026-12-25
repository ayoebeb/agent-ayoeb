// A local stand-in for GitHub's release feed, for the installer end-to-end test only.
// It answers the three things electron-updater's GitHub provider asks a repository for:
// the releases atom feed, the latest release (API path of a custom host), and the files
// of one release (latest.yml and the installer).
//
//   node fake-feed.mjs <port> <tag> <installer> <latest.yml> [owner/repo]
//
// Every request is logged to stdout so the test can show what the app asked for.
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const [portArg, tag, installer, latestYml, repoArg = "ayoebeb/agent-ayoeb"] = process.argv.slice(2);
if (!portArg || !tag || !installer || !latestYml) {
	console.error("usage: node fake-feed.mjs <port> <tag> <installer> <latest.yml> [owner/repo]");
	process.exit(2);
}
const port = Number(portArg);
const installerName = path.basename(installer);
const base = `/${repoArg}/releases`;

const server = createServer((req, res) => {
	const url = (req.url ?? "").split("?")[0];
	console.log(`${new Date().toISOString()} ${req.method} ${url}`);
	if (url === `${base}.atom`) {
		res.setHeader("content-type", "application/atom+xml");
		res.end(
			`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry>` +
				`<id>tag:github.com,2008:Repository/1/${tag}</id>` +
				`<link rel="alternate" type="text/html" href="http://127.0.0.1:${port}${base}/tag/${tag}"/>` +
				`<title>Ayo ${tag.replace(/^v/, "")}</title><content type="html">End-to-end test release</content></entry></feed>`,
		);
	} else if (url === `/api/v3/repos/${repoArg}/releases/latest` || url === `${base}/latest`) {
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ tag_name: tag }));
	} else if (url === `${base}/download/${tag}/latest.yml`) {
		res.setHeader("content-type", "text/yaml");
		res.end(readFileSync(latestYml));
	} else if (url === `${base}/download/${tag}/${installerName}`) {
		res.setHeader("content-type", "application/octet-stream");
		res.setHeader("content-length", String(statSync(installer).size));
		createReadStream(installer).pipe(res);
	} else {
		res.statusCode = 404;
		res.end("not found");
	}
});
server.listen(port, "127.0.0.1", () => console.log(`fake feed for ${repoArg} ${tag} on http://127.0.0.1:${port}`));
