export type Point = { x: number; y: number };
export type ZoomView = { scale: number; x: number; y: number };

export const MIN_SCALE = 1;
export const MAX_SCALE = 6;
export const START_VIEW: ZoomView = { scale: 1, x: 0, y: 0 };

export const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The view while two fingers move: it scales with their spread and follows their middle. */
export function pinchView(start: ZoomView, from: [Point, Point], to: [Point, Point]): ZoomView {
	const spread = distance(from[0], from[1]);
	if (spread < 1) return start;
	const scale = clampScale(start.scale * (distance(to[0], to[1]) / spread));
	const before = midpoint(...from);
	const after = midpoint(...to);
	return scale === MIN_SCALE ? START_VIEW : { scale, x: start.x + (after.x - before.x), y: start.y + (after.y - before.y) };
}

/** The view while one finger drags a zoomed picture. At 1x there is nothing to move. */
export function panView(start: ZoomView, from: Point, to: Point): ZoomView {
	return start.scale <= MIN_SCALE ? START_VIEW : { ...start, x: start.x + (to.x - from.x), y: start.y + (to.y - from.y) };
}

/** A double tap zooms in, or back out when already zoomed. */
export function toggleZoom(view: ZoomView): ZoomView {
	return view.scale > MIN_SCALE ? START_VIEW : { scale: 2.5, x: 0, y: 0 };
}
