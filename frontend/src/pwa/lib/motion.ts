// Motion of the phone app: springs, played with the Web Animations API so they run
// off the main thread (a long chat rendering does not stall them) and only move
// `transform` and `opacity`.
//
// A spring has no fixed duration. Its position and speed at any moment follow from
// a formula, so a finger can grab it mid-flight: the new motion starts from the
// position and the speed the old one had, and nothing jumps.

export type SpringConfig = {
	/** Seconds one swing takes: lower is snappier. Not a duration. */
	response: number;
	/** 1 settles without overshoot; below 1 it overshoots and swings back. */
	damping: number;
};

/** Default for anything that was not thrown: no bounce. */
export const SPRING_SMOOTH: SpringConfig = { response: 0.36, damping: 1 };
/** A sheet or card sliding up. */
export const SPRING_SHEET: SpringConfig = { response: 0.34, damping: 1 };
/** Only after a flick or a throw: a little bounce is right when the gesture carried momentum. */
export const SPRING_FLICK: SpringConfig = { response: 0.34, damping: 0.82 };

export type SpringState = { x: number; v: number };

/** Position and speed, `t` seconds in, of a spring that starts `x0` away from its target at speed `v0`. */
export function springAt(t: number, x0: number, v0: number, config: SpringConfig): SpringState {
	const omega = (2 * Math.PI) / config.response;
	const zeta = Math.min(config.damping, 1);
	if (zeta >= 1) {
		const c = v0 + omega * x0;
		const decay = Math.exp(-omega * t);
		return { x: (x0 + c * t) * decay, v: decay * (c - omega * (x0 + c * t)) };
	}
	const a = zeta * omega;
	const b = omega * Math.sqrt(1 - zeta * zeta);
	const bTerm = (v0 + a * x0) / b;
	const decay = Math.exp(-a * t);
	const cos = Math.cos(b * t);
	const sin = Math.sin(b * t);
	return { x: decay * (x0 * cos + bTerm * sin), v: decay * ((-a * x0 + b * bTerm) * cos + (-a * bTerm - b * x0) * sin) };
}

const STEP_MS = 12;
const MAX_MS = 1500;

/** Seconds until the spring is within half a pixel of rest and no longer moving. */
export function settleTime(x0: number, v0: number, config: SpringConfig): number {
	for (let ms = STEP_MS; ms < MAX_MS; ms += STEP_MS) {
		const { x, v } = springAt(ms / 1000, x0, v0, config);
		if (Math.abs(x) < 0.4 && Math.abs(v) < 8) return ms / 1000;
	}
	return MAX_MS / 1000;
}

/** The positions of a spring from `from` to `to`, one per step, ending exactly on `to`. */
export function springSamples(from: number, to: number, velocity: number, config: SpringConfig): { values: number[]; durationMs: number } {
	const x0 = from - to;
	const durationMs = Math.max(STEP_MS, Math.round(settleTime(x0, velocity, config) * 1000));
	const values: number[] = [];
	for (let ms = 0; ms < durationMs; ms += STEP_MS) values.push(to + springAt(ms / 1000, x0, velocity, config).x);
	values.push(to);
	return { values, durationMs };
}

/** Whether the Web Animations API is really there (a test environment may stub `animate` without ever finishing it). */
export function canAnimate(el: HTMLElement): boolean {
	return typeof el.animate === "function" && typeof Animation !== "undefined";
}

export function prefersReducedMotion(): boolean {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** One thing that moves with the spring's value: how that value looks on it. */
export type Target = { el: HTMLElement; frame: (value: number) => { transform?: string; opacity?: string } };

function paint(target: Target, value: number): void {
	const { transform, opacity } = target.frame(value);
	if (transform !== undefined) target.el.style.transform = transform;
	if (opacity !== undefined) target.el.style.opacity = opacity;
}

/** Puts every target at `value` at once, with nothing animating. */
export function place(targets: Target[], value: number): void {
	for (const target of targets) paint(target, value);
}

/** A spring that is playing. `stop()` freezes it where it is on the screen and says where that is and how fast it was going. */
export class Motion {
	private readonly started = performance.now();
	private readonly animations: Animation[] = [];
	private done = false;
	private cancelled = false;
	readonly durationMs: number;

	constructor(
		private readonly targets: Target[],
		private readonly from: number,
		readonly to: number,
		private readonly velocity: number,
		private readonly config: SpringConfig,
		private readonly onDone: () => void,
	) {
		const { values, durationMs } = springSamples(from, to, velocity, config);
		this.durationMs = durationMs;
		const first = targets[0];
		if (!first || !canAnimate(first.el)) {
			// No Web Animations (a test, an old engine): arrive at once.
			this.finish();
			return;
		}
		for (const target of targets) {
			const keyframes = values.map((value, index) => ({ ...target.frame(value), offset: values.length === 1 ? 1 : index / (values.length - 1) }));
			target.el.style.willChange = "transform, opacity";
			const animation = target.el.animate(keyframes, { duration: durationMs, easing: "linear", fill: "forwards" });
			animation.onfinish = () => this.finish();
			this.animations.push(animation);
		}
		// A finish that never comes (a hidden page, an engine quirk) must not leave a view stuck on screen.
		this.safety = window.setTimeout(() => this.finish(), durationMs + 120);
	}

	private safety: number | undefined;

	/** Where the spring is, and how fast it moves, right now. */
	state(): SpringState {
		if (this.done) return { x: this.to, v: 0 };
		const time = Number(this.animations[0]?.currentTime ?? performance.now() - this.started) / 1000;
		const { x, v } = springAt(time, this.from - this.to, this.velocity, this.config);
		return { x: this.to + x, v };
	}

	private finish(): void {
		if (this.done || this.cancelled) return;
		this.done = true;
		window.clearTimeout(this.safety);
		place(this.targets, this.to);
		this.release();
		this.onDone();
	}

	private release(): void {
		for (const animation of this.animations) animation.cancel();
		for (const target of this.targets) target.el.style.willChange = "";
	}

	/** Freezes the motion where it is. Its end callback never runs. Returns the live position and speed. */
	stop(): { value: number; velocity: number } {
		const { x, v } = this.state();
		if (!this.done) {
			this.cancelled = true;
			window.clearTimeout(this.safety);
			place(this.targets, x);
			this.release();
		}
		return { value: x, velocity: v };
	}
}

/** Plays a spring from `from` to `to`, carrying `velocity` (value units per second) in. */
export function runSpring(targets: Target[], from: number, to: number, velocity: number, config: SpringConfig, onDone: () => void = () => undefined): Motion {
	return new Motion(targets, from, to, velocity, config, onDone);
}

/** A plain fade, for people who asked for less motion. It can be waited for, and cancelled. */
export function runFade(el: HTMLElement, from: number, to: number, durationMs: number, onDone: () => void): { stop: () => void } {
	if (!canAnimate(el)) {
		el.style.opacity = String(to);
		onDone();
		return { stop: () => undefined };
	}
	el.style.opacity = String(from);
	const animation = el.animate([{ opacity: from }, { opacity: to }], { duration: durationMs, easing: "ease-out", fill: "forwards" });
	let live = true;
	animation.onfinish = () => {
		if (!live) return;
		el.style.opacity = String(to);
		animation.cancel();
		onDone();
	};
	return {
		stop: () => {
			live = false;
			animation.cancel();
		},
	};
}
