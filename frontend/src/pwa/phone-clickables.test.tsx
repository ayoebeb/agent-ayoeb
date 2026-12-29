import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorReply, fakePc, fileReply, message, project, renderApp, session, snapshot, standItem } from "./test-pc";

// pdf.js does not run in jsdom: the viewer's choice of it is what matters here.
vi.mock("./components/PdfPages", () => ({
	default: ({ blob }: { blob: Blob }) => <div data-testid="pdf-pages">All pages ({blob.size} bytes)</div>,
}));

const PASSWORD = "secret12";
const created: string[] = [];
const revoked: string[] = [];

beforeEach(() => {
	window.history.replaceState(null, "");
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", PASSWORD);
	created.length = 0;
	revoked.length = 0;
	let next = 0;
	Object.assign(URL, {
		createObjectURL: vi.fn(() => {
			const url = `blob:test/${next++}`;
			created.push(url);
			return url;
		}),
		revokeObjectURL: vi.fn((url: string) => revoked.push(url)),
	});
});

afterEach(async () => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	// Closing a view takes its history entry back a moment later; let that finish before the next test.
	await new Promise((resolve) => setTimeout(resolve, 60));
});

const routes = (messages: ReturnType<typeof message>[], extra: Record<string, unknown> = {}) => ({
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator" })] },
	"GET /api/v1/sessions": { sessions: [] },
	"GET /api/v1/stand": { items: [], auto: [] },
	"GET /api/v1/sessions/mer-orch/conversation": snapshot(messages),
	"GET /api/v1/sessions/mer-orch/workspace/files": { files: [{ path: "README.md" }, { path: "src/app.ts" }] },
	...extra,
});

async function openChat() {
	renderApp();
	await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
	await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
	return screen.findByRole("dialog", { name: "Mer" });
}

const assistant = (text: string) => [message(1, "assistant", text)];

describe("messages are formatted, never raw HTML", () => {
	it("shows bold, lists, headings, code and a table that scrolls sideways", async () => {
		fakePc(
			routes(
				assistant(
					["**Done** with `npm test`", "", "## Next", "", "- one", "- two", "", "| name | status |", "|---|---|", "| login | ok |", "", "```", "const x = 1;", "```"].join("\n"),
				),
			),
		);
		const chat = await openChat();

		// The reader of messages is loaded on first use: give a busy machine time.
		expect((await within(chat).findByText("Done", {}, { timeout: 5_000 })).tagName).toBe("STRONG");
		expect(within(chat).getByRole("heading", { name: "Next" })).toBeInTheDocument();
		expect(within(chat).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["one", "two"]);
		expect(within(chat).getByText("const x = 1;").closest("pre")).toHaveClass("pwa-pre");
		const table = within(chat).getByRole("table");
		expect(table.closest(".pwa-table-scroll")).not.toBeNull();
		expect(within(table).getByRole("cell", { name: "login" })).toBeInTheDocument();
	});

	it("never makes an element out of HTML in a message", async () => {
		fakePc(routes(assistant('Hi <script>window.pwned = 1</script><img src=x onerror="window.pwned=2"> <iframe src="https://evil.example"></iframe> end')));
		const chat = await openChat();

		await waitFor(() => expect(chat.querySelector(".pwa-md")).not.toBeNull());
		expect(chat.querySelector("script, iframe, object, embed")).toBeNull();
		expect(chat.querySelector("img[onerror]")).toBeNull();
		expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
	});
});

describe("links in a chat", () => {
	const text = [
		"[site](https://example.com/a)",
		"[pull](https://github.com/ayoebeb/agent-ayoeb/pull/1)",
		"[other chat](ao://sessions/mer/mer-1)",
		"[report](ao://sessions/mer/mer-orch/artifacts/report.md)",
		"[my pc](http://localhost:3000/app)",
		"[loop](http://127.0.0.1:8080)",
		"[bad](javascript:alert(1))",
		"[data](data:text/html,hi)",
		"[local](file:///C:/secret.txt)",
	].join("\n\n");

	it("opens web addresses outside the app, safely", async () => {
		fakePc(routes(assistant(text)));
		const chat = await openChat();

		const site = await within(chat).findByRole("link", { name: "site" });
		expect(site).toHaveAttribute("href", "https://example.com/a");
		expect(site).toHaveAttribute("target", "_blank");
		expect(site.getAttribute("rel")).toContain("noopener");
		expect(within(chat).getByRole("link", { name: "pull" })).toHaveAttribute("href", "https://github.com/ayoebeb/agent-ayoeb/pull/1");
	});

	it("never makes a link of another scheme", async () => {
		fakePc(routes(assistant(text)));
		const chat = await openChat();

		await within(chat).findByRole("link", { name: "site" });
		for (const name of ["bad", "data", "local"]) {
			expect(within(chat).getByText(name)).toBeInTheDocument();
			expect(within(chat).queryByRole("link", { name })).toBeNull();
			expect(within(chat).queryByRole("button", { name })).toBeNull();
		}
		expect(chat.querySelector('a[href^="javascript"], a[href^="data"], a[href^="file"]')).toBeNull();
	});

	describe("a localhost link", () => {
		const share = (origin = "https://pc.tail1234.ts.net:23000") => ({ "POST /api/v1/phone-links/share": { port: 3000, httpsPort: 23000, origin } });
		const fakeTab = () => ({ closed: false, location: { replace: vi.fn() }, document: { title: "", body: { textContent: "" } }, close: vi.fn() });

		it("opens a tab at once, asks the PC to share the port, then sends the tab to the same path on the tailnet", async () => {
			const tab = fakeTab();
			const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
			const calls = fakePc(routes(assistant(text), share()));
			const chat = await openChat();

			await userEvent.click(await within(chat).findByRole("button", { name: "my pc" }));
			// The tab was opened by the tap itself, empty, before the PC answered.
			expect(open).toHaveBeenCalledWith("about:blank", "_blank");
			await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith("https://pc.tail1234.ts.net:23000/app"));
			const request = calls.find((call) => call.path === "/api/v1/phone-links/share");
			expect(request?.method).toBe("POST");
			expect(request?.body).toEqual({ port: 3000 });
			expect(request?.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
			expect(tab.close).not.toHaveBeenCalled();
			expect(screen.queryByRole("status")).toBeNull();
		});

		it("asks for 127.0.0.1 links by their port too", async () => {
			const tab = fakeTab();
			vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
			const calls = fakePc(routes(assistant(text), share("https://pc.tail1234.ts.net:23001")));
			const chat = await openChat();

			await userEvent.click(await within(chat).findByRole("button", { name: "loop" }));
			await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith("https://pc.tail1234.ts.net:23001/"));
			expect(calls.find((call) => call.path === "/api/v1/phone-links/share")?.body).toEqual({ port: 8080 });
		});

		it("says so, and closes the empty tab, when nothing runs on that port", async () => {
			const tab = fakeTab();
			vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
			fakePc(routes(assistant(text), { "POST /api/v1/phone-links/share": errorReply(409, "NOTHING_RUNNING", "Nothing is running on that port on your PC.") }));
			const chat = await openChat();

			await userEvent.click(await within(chat).findByRole("button", { name: "my pc" }));
			expect(await screen.findByRole("status")).toHaveTextContent("Nothing is running on port 3000 on your PC.");
			expect(tab.close).toHaveBeenCalled();
			expect(tab.location.replace).not.toHaveBeenCalled();
		});

		it("says so when Tailscale is not available", async () => {
			vi.spyOn(window, "open").mockReturnValue(fakeTab() as unknown as Window);
			fakePc(routes(assistant(text), { "POST /api/v1/phone-links/share": errorReply(503, "TAILSCALE_UNAVAILABLE", "x") }));
			const chat = await openChat();

			await userEvent.click(await within(chat).findByRole("button", { name: "my pc" }));
			expect(await screen.findByRole("status")).toHaveTextContent("Tailscale is not available on your PC. Turn it on there and try again.");
		});

		it("offers a button with a tap of its own when the phone does not allow the tab", async () => {
			vi.spyOn(window, "open").mockReturnValue(null);
			fakePc(routes(assistant(text), share()));
			const chat = await openChat();

			await userEvent.click(await within(chat).findByRole("button", { name: "my pc" }));
			const ready = await screen.findByRole("dialog", { name: "Page ready" });
			const open = within(ready).getByRole("link", { name: "Open page" });
			expect(open).toHaveAttribute("href", "https://pc.tail1234.ts.net:23000/app");
			expect(open).toHaveAttribute("target", "_blank");
			await userEvent.click(within(ready).getByRole("button", { name: "Close" }));
			expect(screen.queryByRole("dialog", { name: "Page ready" })).toBeNull();
		});

		it("still says an https localhost address runs on the PC only", async () => {
			const open = vi.spyOn(window, "open");
			fakePc(routes(assistant("[secure](https://localhost:3000/x)")));
			const chat = await openChat();

			await userEvent.click(await within(chat).findByRole("button", { name: "secure" }));
			expect(await screen.findByRole("status")).toHaveTextContent(/runs on your PC only/i);
			expect(open).not.toHaveBeenCalled();
		});
	});

	it("opens another chat in the app, and Back returns to this one", async () => {
		const calls = fakePc(
			routes(assistant(text), {
				"GET /api/v1/sessions/mer-1": { session: session({ id: "mer-1", displayName: "Fix login" }) },
				"GET /api/v1/sessions/mer-1/conversation": snapshot([message(1, "assistant", "Login fixed.")]),
				"GET /api/v1/sessions/mer-1/workspace/files": { files: [] },
			}),
		);
		const chat = await openChat();

		await userEvent.click(await within(chat).findByRole("button", { name: "other chat" }));
		const other = await screen.findByRole("dialog", { name: "Fix login" });
		expect(await within(other).findByText("Login fixed.")).toBeInTheDocument();
		expect(calls.some((call) => call.path === "/api/v1/sessions/mer-1/conversation")).toBe(true);

		await userEvent.click(within(other).getByRole("button", { name: /Back/ }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Fix login" })).toBeNull());
		expect(screen.getByRole("dialog", { name: "Mer" })).toBeInTheDocument();
	});

	it("opens an artifact in the viewer with the password in a header and nowhere in the address", async () => {
		const calls = fakePc(
			routes(assistant(text), {
				"GET /api/v1/sessions/mer-orch/artifact-files/report.md": () => fileReply("# Weekly report\n\nAll **green**.", "text/markdown"),
			}),
		);
		const chat = await openChat();

		await userEvent.click(await within(chat).findByRole("button", { name: "report" }));
		const viewer = await screen.findByRole("dialog", { name: "report.md" });
		expect(await within(viewer).findByRole("heading", { name: "Weekly report" })).toBeInTheDocument();
		expect(within(viewer).getByText("green").tagName).toBe("STRONG");

		const fetched = calls.find((call) => call.path.endsWith("/artifact-files/report.md"))!;
		expect(fetched.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
		for (const call of calls) expect(call.url).not.toContain(PASSWORD);
	});
});

describe("file references", () => {
	it("open a workspace file in the viewer, at the line the message names", async () => {
		const calls = fakePc(
			routes(assistant("The bug is in `src/app.ts:3` and see README.md"), {
				"GET /api/v1/sessions/mer-orch/workspace/file": () => ({ path: "src/app.ts", binary: false, content: "one\ntwo\nthree\nfour", size: 18, contentTruncated: false }),
			}),
		);
		const chat = await openChat();

		await userEvent.click(await within(chat).findByRole("button", { name: "src/app.ts:3" }));
		const viewer = await screen.findByRole("dialog", { name: "app.ts" });
		const marked = await waitFor(() => {
			const line = viewer.querySelector('[data-marked="true"]');
			expect(line).not.toBeNull();
			return line!;
		});
		expect(marked).toHaveTextContent("three");
		expect(calls.find((call) => call.path.endsWith("/workspace/file"))?.query.get("path")).toBe("src/app.ts");
	});

	it("open a bare name the chat's workspace knows", async () => {
		fakePc(
			routes(assistant("Read [the readme](README.md) first."), {
				"GET /api/v1/sessions/mer-orch/workspace/file": () => ({ path: "README.md", binary: false, content: "# Hello", size: 7, contentTruncated: false }),
			}),
		);
		const chat = await openChat();

		await userEvent.click(await within(chat).findByRole("button", { name: "the readme" }));
		const viewer = await screen.findByRole("dialog", { name: "README.md" });
		expect(await within(viewer).findByRole("heading", { name: "Hello" })).toBeInTheDocument();
	});
});

describe("the same file from two links", () => {
	it("opens at the line of the link tapped, not the line of the first tap", async () => {
		fakePc(
			routes(assistant("See `src/app.ts:1` and `src/app.ts:4`"), {
				"GET /api/v1/sessions/mer-orch/workspace/file": () => ({ path: "src/app.ts", binary: false, content: "a\nb\nc\nd", size: 7, contentTruncated: false }),
			}),
		);
		const chat = await openChat();
		const markedText = async () => {
			const viewer = await screen.findByRole("dialog", { name: "app.ts" });
			return waitFor(() => {
				const line = viewer.querySelector('[data-marked="true"]');
				expect(line).not.toBeNull();
				return line!.textContent;
			});
		};

		await userEvent.click(await within(chat).findByRole("button", { name: "src/app.ts:1" }));
		expect(await markedText()).toContain("a");
		await userEvent.click(within(screen.getByRole("dialog", { name: "app.ts" })).getByRole("button", { name: /Back/ }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "app.ts" })).toBeNull());
		await userEvent.click(within(chat).getByRole("button", { name: "src/app.ts:4" }));
		expect(await markedText()).toContain("d");
	});
});

describe("pictures", () => {
	const png = () => fileReply("\u0089PNG", "image/png");

	it("show inside the message, and open full screen with a zoom surface that is freed on close", async () => {
		fakePc(routes(assistant("Here:\n\n![login screen](ao://sessions/mer/mer-orch/artifacts/login.png)"), { "GET /api/v1/sessions/mer-orch/artifact-files/login.png": png }));
		const chat = await openChat();

		const inline = await within(chat).findByRole("img", { name: "login screen" });
		expect(inline.getAttribute("src")).toMatch(/^blob:/);
		await userEvent.click(within(chat).getByRole("button", { name: /Open login screen full screen/ }));

		const box = await screen.findByRole("dialog", { name: "login screen" });
		expect(box.querySelector(".pwa-zoom img")).not.toBeNull();
		const before = revoked.length;
		await userEvent.click(within(box).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "login screen" })).toBeNull());
		// The picture in the message stays; nothing else was left behind.
		expect(revoked.length).toBe(before);
		expect(within(chat).getByRole("img", { name: "login screen" })).toBeInTheDocument();
	});

	it("do not load from the web", async () => {
		const calls = fakePc(routes(assistant("![tracker](https://tracker.example/pixel.png)")));
		const chat = await openChat();

		expect(await within(chat).findByRole("link", { name: "tracker" })).toHaveAttribute("href", "https://tracker.example/pixel.png");
		expect(chat.querySelector("img")).toBeNull();
		expect(calls.every((call) => !call.url.includes("tracker.example"))).toBe(true);
	});

	it("say so when a picture is gone", async () => {
		fakePc(routes(assistant("![old](ao://sessions/mer/mer-orch/artifacts/old.png)"), { "GET /api/v1/sessions/mer-orch/artifact-files/old.png": () => errorReply(404, "ARTIFACT_FILE_NOT_FOUND", "no") }));
		const chat = await openChat();
		expect(await within(chat).findByText(/old: This file is gone/)).toBeInTheDocument();
	});
});

describe("the file viewer", () => {
	const open = async (name: string, reply: () => unknown) => {
		const calls = fakePc(routes(assistant(`[open it](ao://sessions/mer/mer-orch/artifacts/${name})`), { [`GET /api/v1/sessions/mer-orch/artifact-files/${name}`]: reply }));
		const chat = await openChat();
		await userEvent.click(await within(chat).findByRole("button", { name: "open it" }));
		return { calls, viewer: await screen.findByRole("dialog", { name }) };
	};

	it("shows every page of a PDF, not a frame that shows the first", async () => {
		const { viewer } = await open("report.pdf", () => fileReply("%PDF-1.7 ...", "application/pdf"));
		expect(await within(viewer).findByTestId("pdf-pages")).toBeInTheDocument();
		expect(viewer.querySelector("iframe, embed, object")).toBeNull();
	});

	it("shows code with line numbers and text as it is, with Open / Save", async () => {
		const { viewer } = await open("run.py", () => fileReply("print('hi')\nprint('there')", "text/x-python"));
		expect(await within(viewer).findByText("print('there')")).toBeInTheDocument();
		expect(viewer.querySelectorAll(".pwa-code-line")).toHaveLength(2);
		expect(within(viewer).getByRole("button", { name: "Open / Save" })).toBeEnabled();
	});

	it("shows an SVG only as a picture", async () => {
		const { viewer } = await open("logo.svg", () => fileReply('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml"));
		const picture = await within(viewer).findByRole("img", { name: "logo.svg" });
		expect(picture.tagName).toBe("IMG");
		expect(picture.getAttribute("src")).toMatch(/^blob:/);
		expect(viewer.querySelector(".pwa-viewer-body svg, iframe, embed, object, script")).toBeNull();
	});

	it("shows HTML as text, and a page only without scripts and without the app's origin", async () => {
		const { viewer } = await open("page.html", () => fileReply("<h1>Hi</h1><script>alert(1)</script>", "text/html"));
		expect(await within(viewer).findByText("<h1>Hi</h1><script>alert(1)</script>")).toBeInTheDocument();
		expect(viewer.querySelector("iframe, script")).toBeNull();

		await userEvent.click(within(viewer).getByRole("button", { name: "Show page" }));
		const frame = viewer.querySelector("iframe")!;
		expect(frame).not.toBeNull();
		expect(frame.getAttribute("sandbox")).toBe("");
		expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
		expect(frame.getAttribute("src")).toBeNull();
		expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
	});

	it("names an unknown type, with its size, and still offers Open / Save through the share sheet", async () => {
		const share = vi.fn(async () => undefined);
		Object.assign(navigator, { share, canShare: () => true });
		const { viewer } = await open("data.zip", () => fileReply("PK\u0003\u0004zipbytes", "application/zip"));

		expect(await within(viewer).findByText("data.zip", { selector: "p" })).toBeInTheDocument();
		await userEvent.click(within(viewer).getByRole("button", { name: "Open / Save" }));
		await waitFor(() => expect(share).toHaveBeenCalledOnce());
		const [data] = share.mock.calls[0] as unknown as [{ files: File[] }];
		expect(data.files[0]!.name).toBe("data.zip");
		Object.assign(navigator, { share: undefined, canShare: undefined });
	});

	it("frees a picture's blob address when the viewer closes", async () => {
		const { viewer } = await open("a.png", () => fileReply("PNGDATA", "image/png"));
		await within(viewer).findByRole("img", { name: "a.png" });
		const made = created.at(-1)!;
		await userEvent.click(within(viewer).getByRole("button", { name: /Back/ }));
		await waitFor(() => expect(revoked).toContain(made));
	});

	it("says in plain words when the file is gone, too big, or the PC does not answer", async () => {
		const gone = await open("gone.txt", () => errorReply(404, "ARTIFACT_FILE_NOT_FOUND", "not found"));
		expect(await within(gone.viewer).findByRole("alert")).toHaveTextContent(/gone/i);
		cleanup();
		window.localStorage.removeItem("ao.pwa.view"); // a new start, not a return to the chat that was open

		const big = await open("huge.mov", () => new Response("x", { status: 200, headers: { "Content-Length": String(200 * 1024 * 1024) } }));
		expect(await within(big.viewer).findByRole("alert")).toHaveTextContent(/too big/i);
		cleanup();
		window.localStorage.removeItem("ao.pwa.view");

		fakePc(routes(assistant("[open it](ao://sessions/mer/mer-orch/artifacts/off.txt)")));
		const chat = await openChat();
		const link = await within(chat).findByRole("button", { name: "open it" });
		vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
		await userEvent.click(link);
		const viewer = await screen.findByRole("dialog", { name: "off.txt" });
		expect(await within(viewer).findByRole("alert")).toHaveTextContent(/cannot reach your pc/i);
	});
});

describe("Stand cards", () => {
	it("open their link by what it is: a chat in the app, the web outside, a PC address with a note", async () => {
		fakePc(
			routes([], {
				"GET /api/v1/stand": {
					items: [
						standItem({ id: "a", title: "Chat card", link: "ao://sessions/mer/mer-1", detail: "See [the PR](https://github.com/x/y/pull/2) and `src/app.ts`." }),
						standItem({ id: "b", title: "Web card", link: "https://claude.ai/public/artifacts/xyz" }),
						standItem({ id: "c", title: "Local card", link: "http://localhost:5173/" }),
						standItem({ id: "d", title: "Bad card", link: "javascript:alert(1)" }),
					],
					auto: [],
				},
				"GET /api/v1/sessions/mer-1": { session: session({ id: "mer-1", displayName: "Fix login" }) },
				"GET /api/v1/sessions/mer-1/conversation": snapshot([message(1, "assistant", "ok")]),
			}),
		);
		renderApp();

		await userEvent.click(await screen.findByRole("button", { name: /Web card/ }));
		let card = await screen.findByRole("dialog", { name: "Web card" });
		expect(within(card).getByRole("link", { name: "Open link" })).toHaveAttribute("href", "https://claude.ai/public/artifacts/xyz");
		await userEvent.click(within(card).getByRole("button", { name: "Close" }));

		await userEvent.click(await screen.findByRole("button", { name: /Local card/ }));
		card = await screen.findByRole("dialog", { name: "Local card" });
		expect(within(card).getByRole("button", { name: "Open page" })).toBeInTheDocument();
		expect(within(card).queryByText(/runs on your PC only/i)).toBeNull();
		expect(within(card).queryByRole("link", { name: "Open link" })).toBeNull();
		await userEvent.click(within(card).getByRole("button", { name: "Close" }));

		await userEvent.click(await screen.findByRole("button", { name: /Bad card/ }));
		card = await screen.findByRole("dialog", { name: "Bad card" });
		expect(within(card).queryByRole("link", { name: "Open link" })).toBeNull();
		expect(within(card).queryByRole("button", { name: /Open (chat|file)/ })).toBeNull();
		await userEvent.click(within(card).getByRole("button", { name: "Close" }));

		await userEvent.click(await screen.findByRole("button", { name: /Chat card/ }));
		card = await screen.findByRole("dialog", { name: "Chat card" });
		expect(await within(card).findByRole("link", { name: "the PR" })).toHaveAttribute("href", "https://github.com/x/y/pull/2");
		await userEvent.click(within(card).getByRole("button", { name: "Open chat" }));
		expect(await screen.findByRole("dialog", { name: "Fix login" })).toBeInTheDocument();
	});
});

describe("sending photos and files", () => {
	it("sends a photo inside the message and a file through the workspace, naming where the file went", async () => {
		const calls = fakePc(
			routes([], {
				"POST /api/v1/sessions/mer-orch/attachments": { sessionId: "mer-orch", paths: [".ao/attachments/attachment-7.pdf"] },
				"POST /api/v1/sessions/mer-orch/conversation/messages": { turnId: "t1" },
			}),
		);
		const chat = await openChat();

		const input = within(chat).getByLabelText("Attach a photo or file");
		await userEvent.upload(input, [new File(["pixels"], "shot.png", { type: "image/png" }), new File(["%PDF-1.4"], "plan.pdf", { type: "application/pdf" })]);
		const attached = await within(chat).findByRole("list", { name: "Attached" });
		expect(await within(attached).findByText("plan.pdf")).toBeInTheDocument();
		await userEvent.type(within(chat).getByLabelText("Message"), "Please check these");
		await userEvent.click(within(chat).getByRole("button", { name: "Send" }));

		await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(2));
		const [stage, send] = calls.filter((call) => call.method === "POST");
		expect(stage!.path).toBe("/api/v1/sessions/mer-orch/attachments");
		expect(stage!.body).toEqual({ attachments: [{ mimeType: "application/pdf", data: btoa("%PDF-1.4") }] });
		expect(send!.path).toBe("/api/v1/sessions/mer-orch/conversation/messages");
		expect(send!.body?.text).toBe("Please check these\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-7.pdf");
		expect(send!.body?.attachments).toEqual([{ mimeType: "image/png", data: btoa("pixels") }]);
		expect(send!.headers.get("X-AO-Attachment-Upload")).toBe("1");
		expect(send!.headers.get("Authorization")).toBe(`Bearer ${PASSWORD}`);
		for (const call of calls) expect(call.url).not.toContain(PASSWORD);
	});

	it("sends only a text message without staging anything", async () => {
		const calls = fakePc(routes([], { "POST /api/v1/sessions/mer-orch/conversation/messages": {} }));
		const chat = await openChat();
		await userEvent.type(within(chat).getByLabelText("Message"), "Hello");
		await userEvent.click(within(chat).getByRole("button", { name: "Send" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/v1/sessions/mer-orch/conversation/messages"]);
		expect(calls.find((call) => call.method === "POST")?.headers.get("X-AO-Attachment-Upload")).toBeNull();
	});

	it("refuses a file that is too big, and keeps what was written when the PC cannot be reached", async () => {
		const calls = fakePc(routes([], { "POST /api/v1/sessions/mer-orch/conversation/messages": () => errorReply(503, "UNAVAILABLE", "PC busy") }));
		const chat = await openChat();

		const huge = new File(["x"], "movie.mov", { type: "video/quicktime" });
		Object.defineProperty(huge, "size", { value: 60 * 1024 * 1024 });
		await userEvent.upload(within(chat).getByLabelText("Attach a photo or file"), huge);
		expect(await within(chat).findByRole("alert")).toHaveTextContent(/movie\.mov is too big/);
		expect(within(chat).queryByRole("list", { name: "Attached" })).toBeNull();

		await userEvent.type(within(chat).getByLabelText("Message"), "Try again later");
		await userEvent.click(within(chat).getByRole("button", { name: "Send" }));
		await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
		await waitFor(() => expect(within(chat).getByLabelText("Message")).toHaveValue("Try again later"));
	});
});

describe("views stay open under StrictMode (the development build mounts twice)", () => {
	const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
	const depth = () => (window.history.state as { ayoDepth?: number } | null)?.ayoDepth ?? 0;
	const strictChat = async () => {
		renderApp({ strict: true });
		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
		return screen.findByRole("dialog", { name: "Mer" });
	};

	it("keeps a chat open after the tap, with one history entry", async () => {
		fakePc(routes(assistant("hello there")));
		const chat = await strictChat();
		await act(settle);
		expect(screen.getByRole("dialog", { name: "Mer" })).toBe(chat);
		expect(within(chat).getByText("hello there")).toBeInTheDocument();
		expect(depth()).toBe(1);
	});

	it("keeps a Stand card open after the tap", async () => {
		fakePc(routes([], { "GET /api/v1/stand": { items: [standItem()], auto: [] } }));
		renderApp({ strict: true });
		await userEvent.click(await screen.findByRole("button", { name: /Merge the login fix\?/ }));
		await act(settle);
		expect(screen.getByRole("dialog", { name: "Merge the login fix?" })).toBeInTheDocument();
		expect(depth()).toBe(1);
	});

	it("keeps a file viewer open on top of a chat, and the back gesture closes only the top one", async () => {
		fakePc(routes(assistant("[open it](ao://sessions/mer/mer-orch/artifacts/n.txt)"), { "GET /api/v1/sessions/mer-orch/artifact-files/n.txt": () => fileReply("note", "text/plain") }));
		const chat = await strictChat();
		await userEvent.click(await within(chat).findByRole("button", { name: "open it" }));
		await screen.findByRole("dialog", { name: "n.txt" });
		await act(settle);
		expect(screen.getByRole("dialog", { name: "n.txt" })).toBeInTheDocument();
		expect(depth()).toBe(2);

		await act(async () => {
			window.history.back();
			await settle();
		});
		expect(screen.queryByRole("dialog", { name: "n.txt" })).toBeNull();
		expect(screen.getByRole("dialog", { name: "Mer" })).toBeInTheDocument();
		expect(depth()).toBe(1);

		await act(async () => {
			window.history.back();
			await settle();
		});
		expect(screen.queryByRole("dialog", { name: "Mer" })).toBeNull();
		expect(depth()).toBe(0);
	});

	it("leaves the history clean when the Back button closes views", async () => {
		fakePc(routes(assistant("[open it](ao://sessions/mer/mer-orch/artifacts/n.txt)"), { "GET /api/v1/sessions/mer-orch/artifact-files/n.txt": () => fileReply("note", "text/plain") }));
		const chat = await strictChat();
		await userEvent.click(await within(chat).findByRole("button", { name: "open it" }));
		const viewer = await screen.findByRole("dialog", { name: "n.txt" });
		await userEvent.click(within(viewer).getByRole("button", { name: /Back/ }));
		await act(settle);
		expect(screen.queryByRole("dialog", { name: "n.txt" })).toBeNull();
		expect(screen.getByRole("dialog", { name: "Mer" })).toBeInTheDocument();
		expect(depth()).toBe(1);

		await userEvent.click(within(screen.getByRole("dialog", { name: "Mer" })).getByRole("button", { name: /Back/ }));
		await act(settle);
		expect(screen.queryByRole("dialog", { name: "Mer" })).toBeNull();
		expect(depth()).toBe(0);
	});
});

describe("an open chat is light on mobile data", () => {
	it("asks for one message each time, and loads the whole chat again only when something changed", async () => {
		const limits: string[] = [];
		let last = message(2, "assistant", "Two PRs wait.");
		fakePc(
			routes([], {
				"GET /api/v1/sessions/mer-orch/conversation": (call: { query: URLSearchParams }) => {
					limits.push(call.query.get("limit") ?? "");
					return snapshot(call.query.get("limit") === "1" ? [last] : [message(1, "user", "Status?"), last]);
				},
			}),
		);
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /^Chats/ }));
		await userEvent.click(await screen.findByRole("button", { name: /Mer/ }));
		const chat = await screen.findByRole("dialog", { name: "Mer" });
		expect(await within(chat).findByText("Status?")).toBeInTheDocument();
		const full = () => limits.filter((limit) => limit === "80").length;
		expect(full()).toBe(1);

		// Nothing changes: the next checks are single-message asks only.
		await act(() => new Promise((resolve) => setTimeout(resolve, 5_600)));
		expect(limits.filter((limit) => limit === "1").length).toBeGreaterThan(2);
		expect(full()).toBe(1);

		last = message(3, "assistant", "Merged it.");
		await within(chat).findByText("Merged it.", {}, { timeout: 6_000 });
		expect(full()).toBe(2);
	}, 20_000);
});
