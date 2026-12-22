import { useEffect, useRef, useState } from "react";

type PdfModule = typeof import("pdfjs-dist");

let loading: Promise<PdfModule> | undefined;
/** pdf.js and its worker are fetched the first time a PDF opens, never before. The legacy build runs on older iPhones. */
function loadPdfjs(): Promise<PdfModule> {
	loading ??= Promise.all([import("pdfjs-dist/legacy/build/pdf.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")]).then(([pdfjs, worker]) => {
		pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
		return pdfjs as unknown as PdfModule;
	});
	return loading;
}

/** The most pages drawn at once; the rest draw as they scroll near. */
const NEAR_PAGES = 2;

/**
 * Every page of a PDF, one under the other, as sharp canvases that fit the
 * width. (A phone browser's own PDF frame shows only the first page.) A page is
 * drawn when it comes near the screen and freed again once it is far away.
 */
export default function PdfPages({ blob, onError }: { blob: Blob; onError: (message: string) => void }) {
	const [pages, setPages] = useState<number>();
	const host = useRef<HTMLDivElement>(null);
	const docRef = useRef<import("pdfjs-dist").PDFDocumentProxy | undefined>(undefined);
	const onErrorRef = useRef(onError);
	onErrorRef.current = onError;

	useEffect(() => {
		let cancelled = false;
		let loadingTask: import("pdfjs-dist").PDFDocumentLoadingTask | undefined;
		void (async () => {
			try {
				const [pdfjs, data] = await Promise.all([loadPdfjs(), blob.arrayBuffer()]);
				if (cancelled) return;
				loadingTask = pdfjs.getDocument({ data: new Uint8Array(data) });
				const doc = await loadingTask.promise;
				if (cancelled) return void loadingTask.destroy();
				docRef.current = doc;
				setPages(doc.numPages);
			} catch {
				if (!cancelled) onErrorRef.current("This PDF could not be read. Use Open / Save to look at it in another app.");
			}
		})();
		return () => {
			cancelled = true;
			void loadingTask?.destroy();
			docRef.current = undefined;
		};
	}, [blob]);

	return (
		<div className="pwa-pdf" ref={host}>
			{pages === undefined ? <p className="pwa-muted pwa-pad">Opening PDF…</p> : null}
			{Array.from({ length: pages ?? 0 }, (_, index) => (
				<PdfPage docRef={docRef} index={index + 1} key={index} />
			))}
		</div>
	);
}

function PdfPage({ docRef, index }: { docRef: { current: import("pdfjs-dist").PDFDocumentProxy | undefined }; index: number }) {
	const box = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const [near, setNear] = useState(index <= NEAR_PAGES);
	const [ratio, setRatio] = useState(1.414);

	useEffect(() => {
		const element = box.current;
		if (!element || typeof IntersectionObserver === "undefined") return;
		const watcher = new IntersectionObserver((entries) => setNear(entries.some((entry) => entry.isIntersecting)), { rootMargin: "100% 0px" });
		watcher.observe(element);
		return () => watcher.disconnect();
	}, []);

	useEffect(() => {
		const element = canvas.current;
		const doc = docRef.current;
		if (!near || !element || !doc) {
			// Far from the screen: give the drawing back.
			if (element) element.width = element.height = 0;
			return;
		}
		let task: import("pdfjs-dist").RenderTask | undefined;
		let cancelled = false;
		void doc.getPage(index).then((page) => {
			if (cancelled) return;
			const natural = page.getViewport({ scale: 1 });
			setRatio(natural.height / natural.width);
			const width = box.current?.clientWidth || natural.width;
			const scale = (width / natural.width) * Math.min(window.devicePixelRatio || 1, 2);
			const viewport = page.getViewport({ scale });
			element.width = Math.floor(viewport.width);
			element.height = Math.floor(viewport.height);
			const context = element.getContext("2d");
			if (!context) return;
			task = page.render({ canvas: element, canvasContext: context, viewport });
			task.promise.catch(() => undefined);
		});
		return () => {
			cancelled = true;
			task?.cancel();
		};
	}, [near, docRef, index]);

	return (
		<div aria-label={`Page ${index}`} className="pwa-pdf-page" ref={box} role="img" style={{ aspectRatio: `1 / ${ratio}` }}>
			<canvas ref={canvas} />
		</div>
	);
}
