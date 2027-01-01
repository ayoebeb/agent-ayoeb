import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "./api";
import { describeFileError, formatBytes, imageTypeFor, loadFile, shareFile, useBlobUrl, viewKindFor } from "./files";

afterEach(() => vi.restoreAllMocks());

describe("viewKindFor", () => {
	it.each([
		["shot.png", "", "image"],
		["photo.JPG", "", "image"],
		["anim.webp", "", "image"],
		["logo.svg", "", "svg"],
		["report.pdf", "", "pdf"],
		["notes.md", "", "markdown"],
		["page.html", "", "html"],
		["app.tsx", "", "code"],
		["main.go", "", "code"],
		["data.json", "", "code"],
		["build.log", "", "text"],
		["README", "text/plain", "text"],
		["archive.zip", "application/zip", "unknown"],
		["sheet.xlsx", "", "unknown"],
		["noext", "application/octet-stream", "unknown"],
		["blob", "application/pdf", "pdf"],
		["blob", "image/svg+xml", "svg"],
		["blob", "text/html", "html"],
	])("%s (%s) opens as %s", (path, mime, expected) => {
		expect(viewKindFor(path, mime)).toBe(expected);
	});

	it("never lets a PC-sent type turn an SVG into something that could run", () => {
		expect(imageTypeFor("a.svg", "text/html")).toBe("image/svg+xml");
		expect(imageTypeFor("a.png", "text/html")).toBe("image/png");
		expect(imageTypeFor("a.jpeg", "")).toBe("image/jpeg");
	});
});

describe("describeFileError", () => {
	it("says gone, too big and not reachable in plain words", () => {
		expect(describeFileError(new ApiError(404, "ARTIFACT_FILE_NOT_FOUND", "x"))).toMatch(/is weg/i);
		expect(describeFileError(new ApiError(413, "FILE_TOO_LARGE", "x"))).toMatch(/te groot/i);
		expect(describeFileError(new ApiError(0, undefined, "x"))).toMatch(/niet bereikbaar/i);
		// A script error is technical: the person gets a plain sentence, not "boom".
		expect(describeFileError(new Error("boom"))).toBe("Er ging iets mis");
	});
});

function fakeApi(handlers: { blob?: (path: string, query?: Record<string, unknown>) => Promise<{ blob: Blob; type: string }>; get?: (path: string, query?: Record<string, unknown>) => Promise<unknown> }) {
	const urls: string[] = [];
	const api: Api = {
		get: (async (path: string, query?: Record<string, unknown>) => {
			urls.push(path + (query ? `?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString()}` : ""));
			return handlers.get?.(path, query);
		}) as Api["get"],
		post: vi.fn() as unknown as Api["post"],
		send: async () => undefined as never,
		probe: async () => true,
		getBlob: async (path, query) => {
			urls.push(path + (query ? `?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString()}` : ""));
			return handlers.blob!(path, query);
		},
	};
	return { api, urls };
}

describe("loadFile", () => {
	it("reads an artifact from its route, every path part escaped", async () => {
		const { api, urls } = fakeApi({ blob: async () => ({ blob: new Blob(["%PDF"]), type: "application/pdf" }) });
		const file = await loadFile(api, { source: "artifact", sessionId: "s 1", path: "out/week 51.pdf" });
		expect(urls).toEqual(["/api/v1/sessions/s%201/artifact-files/out/week%2051.pdf"]);
		expect(file).toMatchObject({ name: "week 51.pdf", kind: "pdf" });
	});

	it("draws an SVG as an image type whatever the PC called it", async () => {
		const { api } = fakeApi({ blob: async () => ({ blob: new Blob(["<svg/>"], { type: "text/html" }), type: "text/html" }) });
		const file = await loadFile(api, { source: "artifact", sessionId: "s", path: "x.svg" });
		expect(file.kind).toBe("svg");
		expect(file.blob.type).toBe("image/svg+xml");
	});

	it("reads a workspace text file as text, and a picture from the blob route", async () => {
		const { api, urls } = fakeApi({
			get: async () => ({ binary: false, content: "line1\nline2", size: 11 }),
			blob: async () => ({ blob: new Blob(["png"]), type: "image/png" }),
		});
		const text = await loadFile(api, { source: "workspace", sessionId: "s", path: "src/a.ts", line: 2 });
		expect(text).toMatchObject({ kind: "code", line: 2, name: "a.ts" });
		expect(await text.blob.text()).toBe("line1\nline2");
		const picture = await loadFile(api, { source: "workspace", sessionId: "s", path: "docs/a.png" });
		expect(picture.kind).toBe("image");
		expect(urls).toEqual(["/api/v1/sessions/s/workspace/file?path=src%2Fa.ts", "/api/v1/sessions/s/workspace/file/blob?path=docs%2Fa.png&side=after"]);
	});

	it("shows a binary workspace file as name and size only", async () => {
		const { api } = fakeApi({ get: async () => ({ binary: true, content: "", size: 2048 }) });
		const file = await loadFile(api, { source: "workspace", sessionId: "s", path: "dist/app.zip" });
		expect(file).toMatchObject({ kind: "unknown", size: 2048, name: "app.zip" });
		expect(file.blob.size).toBe(0);
	});

	it("tries the artifacts of the session when the workspace does not have the file", async () => {
		const { api, urls } = fakeApi({
			get: async () => {
				throw new ApiError(404, "WORKSPACE_FILE_NOT_FOUND", "no");
			},
			blob: async () => ({ blob: new Blob(["# hi"]), type: "text/markdown" }),
		});
		const file = await loadFile(api, { source: "workspace", sessionId: "s", path: "out/notes.md", line: 3 });
		expect(urls.at(-1)).toBe("/api/v1/sessions/s/artifact-files/out/notes.md");
		expect(file).toMatchObject({ kind: "markdown", line: 3 });
	});

	it("passes on a missing file, a too big file and a dead PC", async () => {
		const gone = fakeApi({ blob: async () => Promise.reject(new ApiError(404, "ARTIFACT_FILE_NOT_FOUND", "no")) });
		await expect(loadFile(gone.api, { source: "artifact", sessionId: "s", path: "a.png" })).rejects.toMatchObject({ status: 404 });
		const offline = fakeApi({ blob: async () => Promise.reject(new ApiError(0, undefined, "off")) });
		await expect(loadFile(offline.api, { source: "artifact", sessionId: "s", path: "a.png" })).rejects.toMatchObject({ status: 0 });
	});

	it("never asks the PC for a path that climbs out of the folder", async () => {
		const { api, urls } = fakeApi({ blob: async () => ({ blob: new Blob(), type: "text/plain" }) });
		await expect(loadFile(api, { source: "artifact", sessionId: "s", path: "../../etc/passwd" })).rejects.toMatchObject({ status: 404 });
		expect(urls).toEqual([]);
	});

	it("never puts a password in an address (it has none to put)", async () => {
		const { api, urls } = fakeApi({ blob: async () => ({ blob: new Blob(["x"]), type: "text/plain" }) });
		await loadFile(api, { source: "artifact", sessionId: "s", path: "a.txt" });
		expect(urls.join()).not.toMatch(/password|token|secret|Bearer/i);
	});
});

describe("useBlobUrl", () => {
	it("frees the address when the view closes or the file changes", () => {
		const create = vi.fn().mockReturnValueOnce("blob:one").mockReturnValueOnce("blob:two");
		const revoke = vi.fn();
		vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
		const first = new Blob(["a"]);
		const second = new Blob(["b"]);
		const view = renderHook(({ blob }) => useBlobUrl(blob), { initialProps: { blob: first as Blob | undefined } });
		expect(view.result.current).toBe("blob:one");
		view.rerender({ blob: second });
		expect(revoke).toHaveBeenCalledWith("blob:one");
		expect(view.result.current).toBe("blob:two");
		view.unmount();
		expect(revoke).toHaveBeenCalledWith("blob:two");
	});
});

describe("shareFile", () => {
	const blob = new Blob(["hello"], { type: "text/plain" });

	it("hands the file to the share sheet when the phone can share files", async () => {
		const share = vi.fn(async () => undefined);
		const canShare = vi.fn(() => true);
		const result = await shareFile({ name: "a.txt", blob }, { navigator: { share, canShare } as unknown as Navigator });
		expect(result).toBe("shared");
		const [data] = share.mock.calls[0] as unknown as [{ files: File[]; title: string }];
		expect(data.files[0]).toBeInstanceOf(File);
		expect(data.files[0]!.name).toBe("a.txt");
	});

	it("is quiet when the person closes the share sheet", async () => {
		const share = vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { name: "AbortError" })));
		expect(await shareFile({ name: "a.txt", blob }, { navigator: { share, canShare: () => true } as unknown as Navigator })).toBe("cancelled");
	});

	it("downloads instead where files cannot be shared, and frees the address after", async () => {
		vi.useFakeTimers();
		const create = vi.fn(() => "blob:dl");
		const revoke = vi.fn();
		vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
		const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
		const result = await shareFile({ name: "a.txt", blob }, { navigator: {} as Navigator });
		expect(result).toBe("downloaded");
		expect(click).toHaveBeenCalledOnce();
		expect(revoke).not.toHaveBeenCalled();
		vi.advanceTimersByTime(11_000);
		expect(revoke).toHaveBeenCalledWith("blob:dl");
		vi.useRealTimers();
	});
});

describe("formatBytes", () => {
	it("reads sizes", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(2048)).toBe("2.0 KB");
		expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
	});
});
