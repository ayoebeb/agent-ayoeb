// The maths of a drag that feels physical: how far a finger is followed past an
// edge, where a flick would come to rest, and whether a sheet should close.
// Pure functions, so they can be tested without a screen or a clock.

/**
 * How far an element follows the finger once it is dragged past its edge: the
 * further out, the less it follows, and it never reaches `dimension`. This is
 * the curve of iOS scroll views.
 */
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
	if (overshoot === 0 || dimension <= 0) return 0;
	const sign = overshoot < 0 ? -1 : 1;
	const distance = Math.abs(overshoot);
	return sign * ((distance * dimension * constant) / (dimension + constant * distance));
}

/** Where a flick comes to rest, as a distance from where the finger lifted (px/s in, px out). Apple's exponential-decay form. */
export function project(velocity: number, decelerationRate = 0.998): number {
	return ((velocity / 1000) * decelerationRate) / (1 - decelerationRate);
}

/** The last ~100 ms of a finger, to read its speed at the moment it lifts. */
export class VelocityTracker {
	private samples: { t: number; v: number }[] = [];
	constructor(private readonly windowMs = 100) {}

	reset(): void {
		this.samples = [];
	}

	push(time: number, value: number): void {
		this.samples.push({ t: time, v: value });
		while (this.samples.length > 2 && time - this.samples[0]!.t > this.windowMs) this.samples.shift();
	}

	/** Units per second over the recent samples; 0 when the finger has been still. */
	velocity(now?: number): number {
		const last = this.samples.at(-1);
		const first = this.samples[0];
		if (!last || !first || last === first) return 0;
		// A finger that rested before lifting is not moving: a stale last sample must not count as a flick.
		if (now !== undefined && now - last.t > this.windowMs) return 0;
		const dt = last.t - first.t;
		return dt > 0 ? ((last.v - first.v) / dt) * 1000 : 0;
	}
}

export type DragIntent = "undecided" | "drag" | "scroll" | "ignore";

/**
 * Whether a touch that moved by (dx, dy) is closing the sheet or scrolling what
 * is inside it. A sheet only takes a downward pull, and only while the content
 * under the finger is already at its top; anything else belongs to the scroll.
 */
export function dragIntent({ dx, dy, scrollTop, fromHandle, slop = 8 }: { dx: number; dy: number; scrollTop: number; fromHandle: boolean; slop?: number }): DragIntent {
	if (Math.abs(dx) < slop && Math.abs(dy) < slop) return "undecided";
	if (Math.abs(dx) > Math.abs(dy)) return "ignore";
	if (fromHandle) return "drag";
	return dy > 0 && scrollTop <= 0 ? "drag" : "scroll";
}

/** Fraction of the sheet that has to be gone, once the flick is added, for it to close. */
const CLOSE_AT = 0.5;
/** A downward flick faster than this closes the sheet from anywhere; an upward one always keeps it. */
const FLICK = 700;

/** Close or stay, read from where the sheet would come to rest and the direction of the finger. Position and speed both count. */
export function shouldDismiss({ offset, velocity, size }: { offset: number; velocity: number; size: number }): boolean {
	if (velocity < -FLICK / 2) return false;
	if (velocity > FLICK) return true;
	return offset + project(velocity) > size * CLOSE_AT;
}

/** The offset a sheet is drawn at while the finger has pulled it by `pull`: 1:1 downward, resisted upward. */
export function sheetOffset(pull: number, size: number): number {
	return pull >= 0 ? pull : rubberband(pull, size);
}
