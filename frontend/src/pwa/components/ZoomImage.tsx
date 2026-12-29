import { useRef, useState, type PointerEvent } from "react";
import { panView, pinchView, START_VIEW, toggleZoom, type Point, type ZoomView } from "../lib/zoom";

/**
 * A picture that pinches to zoom, drags when zoomed, and double-taps in and out.
 * It is drawn through an `<img>` only, so a picture can never run anything.
 */
export function ZoomImage({ src, alt }: { src: string; alt: string }) {
	const [view, setView] = useState<ZoomView>(START_VIEW);
	const pointers = useRef(new Map<number, Point>());
	const gesture = useRef<{ view: ZoomView; points: Point[] }>({ view: START_VIEW, points: [] });
	const lastTap = useRef(0);

	const begin = () => {
		gesture.current = { view, points: [...pointers.current.values()] };
	};
	const down = (event: PointerEvent<HTMLDivElement>) => {
		event.currentTarget.setPointerCapture?.(event.pointerId);
		pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		begin();
		if (pointers.current.size === 1) {
			const now = Date.now();
			if (now - lastTap.current < 300) setView((current) => toggleZoom(current));
			lastTap.current = now;
		}
	};
	const move = (event: PointerEvent<HTMLDivElement>) => {
		if (!pointers.current.has(event.pointerId)) return;
		pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		const points = [...pointers.current.values()];
		const start = gesture.current;
		if (points.length >= 2 && start.points.length >= 2) setView(pinchView(start.view, [start.points[0]!, start.points[1]!], [points[0]!, points[1]!]));
		else if (points.length === 1 && start.points.length === 1) setView(panView(start.view, start.points[0]!, points[0]!));
	};
	const up = (event: PointerEvent<HTMLDivElement>) => {
		pointers.current.delete(event.pointerId);
		begin();
	};

	return (
		<div className="pwa-zoom" data-no-swipe={view.scale > 1.01 || undefined} onPointerCancel={up} onPointerDown={down} onPointerMove={move} onPointerUp={up}>
			<img alt={alt} draggable={false} src={src} style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
		</div>
	);
}
