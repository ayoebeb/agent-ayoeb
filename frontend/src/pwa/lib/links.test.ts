import { describe, expect, it } from "vitest";
import { classifyLink, joinFromDir, looksLikeFile } from "./links";

const kind = (href: string | undefined, known?: (reference: string) => string | undefined, baseDir?: string) => classifyLink(href, known, baseDir).kind;

describe("classifyLink: web addresses", () => {
	it("opens http and https outside the app, claude.ai artifacts and GitHub included", () => {
		expect(classifyLink("https://example.com/a?b=1#c")).toEqual({ kind: "external", url: "https://example.com/a?b=1#c" });
		expect(classifyLink("http://example.com")).toEqual({ kind: "external", url: "http://example.com/" });
		expect(kind("https://claude.ai/public/artifacts/abc")).toBe("external");
		expect(kind("https://github.com/ayoebeb/agent-ayoeb/pull/12")).toBe("external");
		expect(kind("  HTTPS://Example.com/x  ")).toBe("external");
	});

	it.each([
		["http://localhost:3000", 3000, "/"],
		["http://localhost:3000/login?next=%2Fa#top", 3000, "/login?next=%2Fa#top"],
		["http://127.0.0.1:8080/a", 8080, "/a"],
		["http://[::1]:3000/", 3000, "/"],
		["http://0.0.0.0:5173/x", 5173, "/x"],
		["http://localhost/docs", 80, "/docs"],
		["HTTP://LOCALHOST:3000/A", 3000, "/A"],
		["http://localhost.:3000/", 3000, "/"],
	])("lets the PC share %s: port %i, then %s", (address, port, path) => {
		expect(classifyLink(address)).toEqual({ kind: "local-page", port, path });
	});

	it.each(["https://localhost/x", "https://127.0.0.1:8443/", "http://127.5.5.5", "http://app.localhost:5173", "http://localhost:0", "https://[::1]:3000/"])(
		"says %s runs on the PC only",
		(address) => {
			expect(kind(address)).toBe("pc-only");
		},
	);

	it("never shares a port for an address with a password in it", () => {
		expect(kind("http://user:pass@localhost:3000/")).toBe("none");
		expect(kind("http://localhost:70000/")).toBe("none");
	});

	it("never follows an address with a password in it", () => {
		expect(kind("https://user:pass@example.com/")).toBe("none");
	});
});

describe("classifyLink: schemes that are never clickable", () => {
	it.each([
		"javascript:alert(1)",
		"JaVaScRiPt:alert(1)",
		" javascript:alert(1)",
		"java\nscript:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"file:///C:/Windows/win.ini",
		"blob:https://pc/abc",
		"vbscript:x",
		"mailto:a@b.nl",
		"tel:112",
		"ftp://example.com/x",
		"intent://x#Intent;end",
		"//evil.example.com/x",
		"\\\\server\\share\\x",
		"",
		"#",
	])("%j", (href) => {
		expect(kind(href)).toBe("none");
	});

	it("is not fooled by a missing value", () => {
		expect(kind(undefined)).toBe("none");
	});
});

describe("classifyLink: ao:// links", () => {
	it("opens a chat in the app", () => {
		expect(classifyLink("ao://sessions/agent-ayoeb/agent-ayoeb-105")).toEqual({ kind: "session", projectId: "agent-ayoeb", sessionId: "agent-ayoeb-105" });
	});

	it("opens an artifact in the viewer, with its path decoded", () => {
		expect(classifyLink("ao://sessions/proj/s-1/artifacts/reports/week%2051.md")).toEqual({ kind: "artifact", projectId: "proj", sessionId: "s-1", path: "reports/week 51.md" });
	});

	it.each(["ao://sessions/proj", "ao://sessions/proj/s-1/artifacts", "ao://sessions/proj/s-1/artifacts/../x", "ao://sessions/proj/s-1/other/x", "ao://other/proj/s-1", "ao://sessions//s-1", "ao://sessions/proj/s-1?x=1"])(
		"refuses the malformed %s",
		(href) => {
			expect(kind(href)).toBe("none");
		},
	);
});

describe("classifyLink: files", () => {
	it("opens a path of the workspace, at a line when one is given", () => {
		expect(classifyLink("src/app/main.ts")).toEqual({ kind: "file", path: "src/app/main.ts" });
		expect(classifyLink("src/app/main.ts:42")).toEqual({ kind: "file", path: "src/app/main.ts", line: 42 });
		expect(classifyLink("src/app/main.ts:42:7")).toEqual({ kind: "file", path: "src/app/main.ts", line: 42 });
		expect(classifyLink("src/app/main.ts#L120-L130")).toEqual({ kind: "file", path: "src/app/main.ts", line: 120 });
	});

	it("opens a bare name only when the chat's file list knows it", () => {
		expect(kind("README.md")).toBe("none");
		const known = (reference: string) => (reference === "README.md" ? "README.md" : undefined);
		expect(classifyLink("README.md", known)).toEqual({ kind: "file", path: "README.md" });
	});

	it("opens a Windows drive path and an absolute one", () => {
		expect(classifyLink("C:\\work\\repo\\a.ts:3")).toEqual({ kind: "file", path: "C:/work/repo/a.ts", line: 3 });
		expect(kind("/home/user/repo/a.ts")).toBe("file");
	});

	it("never climbs out of the workspace", () => {
		expect(kind("../../secret/key.pem")).toBe("none");
		expect(kind("a/../../b.txt")).toBe("none");
	});

	it("starts a relative path in the folder of the Markdown file it is in", () => {
		expect(classifyLink("chart.png", undefined, "reports/q4")).toEqual({ kind: "file", path: "reports/q4/chart.png" });
		expect(classifyLink("../shared/data.csv", undefined, "reports/q4")).toEqual({ kind: "file", path: "reports/shared/data.csv" });
		expect(kind("../../../x.md", undefined, "a")).toBe("none");
	});
});

describe("classifyLink: the same message", () => {
	it("leaves a heading link to the page", () => {
		expect(classifyLink("#install")).toEqual({ kind: "anchor", id: "install" });
	});
});

describe("joinFromDir and looksLikeFile", () => {
	it("joins and refuses an escape", () => {
		expect(joinFromDir("", "a.png")).toBe("a.png");
		expect(joinFromDir("docs", "./img/a%20b.png")).toBe("docs/img/a b.png");
		expect(joinFromDir("docs", "../../a.png")).toBeUndefined();
	});

	it("tells a file from a word or a command", () => {
		for (const yes of ["src/app.ts", "src/app.ts:12", "./a/b.json", "README.md", "C:\\x\\y.ts"]) expect(looksLikeFile(yes)).toBe(true);
		for (const no of ["npm run dev", "and/or", "foo", "v1.2 beta", ""]) expect(looksLikeFile(no)).toBe(false);
	});
});
