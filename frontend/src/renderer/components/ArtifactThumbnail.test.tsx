import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactRow } from "../lib/artifacts";
import { ArtifactThumbnail } from "./ArtifactThumbnail";

vi.mock("./PdfPreview", () => ({
	PdfPreview: ({ onError, src }: { onError: () => void; src: string }) => <button data-testid="pdf-preview" data-src={src} onClick={onError} type="button" />,
}));

const VERSION = "2026-10-28T10:00:00Z";

function renderThumbnails(rows: ArtifactRow[]) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrap = (current: ArtifactRow[]) => (
		<QueryClientProvider client={client}>
			{current.map((row) => <ArtifactThumbnail key={row.path} row={row} />)}
		</QueryClientProvider>
	);
	const view = render(wrap(rows));
	return { ...view, client, rerender: (current: ArtifactRow[]) => view.rerender(wrap(current)) };
}

describe("local video artifact thumbnails", () => {
	const RAW = "http://127.0.0.1:3001/api/v1/sessions/session-1/preview/files/renders/clip.mp4?source=artifact&raw=true";
	const local = (path: string, rawUrl: string): ArtifactRow => ({ path, name: path, kind: "file", updatedAt: VERSION, sessionId: "session-1", sessionTitle: "Local output", rawUrl });

	beforeEach(() => {
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
			observe() { this.callback([{ isIntersecting: true }]); }
			disconnect() {}
		});
		vi.stubGlobal("ResizeObserver", class {
			observe() {}
			unobserve() {}
			disconnect() {}
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it.each(["renders/clip.mp4", "take.webm", "screen.mov"])("streams a poster frame for %s with a metadata-only preload", async (path) => {
		const { container } = renderThumbnails([local(path, RAW)]);

		const video = await waitFor(() => {
			const element = container.querySelector("video");
			expect(element).not.toBeNull();
			return element as HTMLVideoElement;
		});
		expect(video).toHaveAttribute("src", RAW);
		expect(video).toHaveAttribute("preload", "metadata");
		expect(video).toHaveAttribute("crossorigin", "anonymous");
		expect(video.muted).toBe(true);
		expect(video).not.toHaveAttribute("controls");
		expect(video).not.toHaveAttribute("autoplay");
		expect(screen.queryByTitle("No preview available")).not.toBeInTheDocument();
	});

	it("falls back to the placeholder when the video cannot be decoded", async () => {
		const { container } = renderThumbnails([local("renders/clip.mp4", RAW)]);

		const video = await waitFor(() => {
			const element = container.querySelector("video");
			expect(element).not.toBeNull();
			return element as HTMLVideoElement;
		});
		fireEvent.error(video);
		expect(await screen.findByTitle("No preview available")).toBeInTheDocument();
		expect(container.querySelector("video")).toBeNull();
	});
});
