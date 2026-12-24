import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Motion, place, runSpring, settleTime, SPRING_FLICK, SPRING_SHEET, springAt, springSamples, type Target } from "./motion";

describe("springAt", () => {
	it("starts where it was told, at the speed it was told", () => {
		const { x, v } = springAt(0, 300, -120, SPRING_SHEET);
		expect(x).toBeCloseTo(300, 9);
		expect(v).toBeCloseTo(-120, 6);
		const under = springAt(0, 300, 500, SPRING_FLICK);
		expect(under.x).toBeCloseTo(300, 9);
		expect(under.v).toBeCloseTo(500, 6);
	});

	it("agrees with its own speed: the slope of the position is the speed", () => {
		for (const config of [SPRING_SHEET, SPRING_FLICK]) {
			for (const t of [0.02, 0.1, 0.25]) {
				const h = 1e-5;
				const slope = (springAt(t + h, 200, 300, config).x - springAt(t - h, 200, 300, config).x) / (2 * h);
				expect(slope).toBeCloseTo(springAt(t, 200, 300, config).v, 2);
			}
		}
	});

	it("settles without overshoot when critically damped, and swings past when it is not", () => {
		const crit = Array.from({ length: 60 }, (_, i) => springAt(i / 100, 400, 0, SPRING_SHEET).x);
		expect(crit.every((x) => x >= -1e-9)).toBe(true);
		const bouncy = Array.from({ length: 60 }, (_, i) => springAt(i / 100, 400, 0, SPRING_FLICK).x);
		expect(bouncy.some((x) => x < -1)).toBe(true);
	});

	it("is at rest long after", () => {
		const { x, v } = springAt(2, 800, 900, SPRING_FLICK);
		expect(Math.abs(x)).toBeLessThan(0.01);
		expect(Math.abs(v)).toBeLessThan(0.1);
	});
});

describe("springSamples", () => {
	it("ends exactly on the target and does not run for ever", () => {
		const { values, durationMs } = springSamples(900, 0, 0, SPRING_SHEET);
		expect(values.at(-1)).toBe(0);
		expect(values[0]).toBeCloseTo(900, 9);
		expect(durationMs).toBeGreaterThan(150);
		expect(durationMs).toBeLessThanOrEqual(1500);
		expect(settleTime(900, 0, SPRING_SHEET)).toBeLessThan(0.8);
	});

	it("carries the speed it starts with: a flick keeps going the way it was going", () => {
		const slow = springSamples(100, 0, 0, SPRING_SHEET).values;
		const flung = springSamples(100, 0, 3000, SPRING_SHEET).values; // away from the target, fast
		expect(flung[1]!).toBeGreaterThan(slow[1]!);
		expect(Math.max(...flung)).toBeGreaterThan(100);
	});
});

/** A stand-in for the Web Animations API whose clock the test turns by hand. */
class FakeAnimation {
	currentTime = 0;
	onfinish: (() => void) | null = null;
	cancelled = false;
	constructor(
		readonly keyframes: Keyframe[],
		readonly duration: number,
	) {}
	cancel() {
		this.cancelled = true;
	}
}

let animations: FakeAnimation[] = [];

function element(): HTMLElement {
	const el = document.createElement("div");
	(el as unknown as { animate: unknown }).animate = (keyframes: Keyframe[], options: { duration: number }) => {
		const animation = new FakeAnimation(keyframes, options.duration);
		animations.push(animation);
		return animation;
	};
	return el;
}

const slide = (el: HTMLElement): Target => ({ el, frame: (value) => ({ transform: `translate3d(0, ${value}px, 0)` }) });
const yOf = (keyframe: Keyframe) => Number(/translate3d\(0, (-?[\d.e-]+)px/.exec(String(keyframe.transform))?.[1]);

describe("Motion (a spring played with the Web Animations API)", () => {
	beforeEach(() => {
		animations = [];
		vi.stubGlobal("Animation", FakeAnimation);
	});
	afterEach(() => vi.unstubAllGlobals());

	it("plays on the compositor properties only and arrives exactly", () => {
		const el = element();
		const done = vi.fn();
		const motion = runSpring([slide(el)], 600, 0, 0, SPRING_SHEET, done);
		const frames = animations[0]!.keyframes;
		expect(frames.every((frame) => Object.keys(frame).every((key) => ["transform", "opacity", "offset"].includes(key)))).toBe(true);
		expect(yOf(frames[0]!)).toBeCloseTo(600, 6);
		expect(yOf(frames.at(-1)!)).toBe(0);
		animations[0]!.onfinish?.();
		expect(done).toHaveBeenCalledOnce();
		expect(el.style.transform).toBe("translate3d(0, 0px, 0)");
		expect(motion.state()).toEqual({ x: 0, v: 0 });
	});

	it("is grabbed where it is on the screen, not where it is going", () => {
		const el = element();
		const done = vi.fn();
		const motion = runSpring([slide(el)], 600, 0, 0, SPRING_SHEET, done);
		animations[0]!.currentTime = 120; // 120 ms in
		const expected = springAt(0.12, 600, 0, SPRING_SHEET);
		const grabbed = motion.stop();
		expect(grabbed.value).toBeCloseTo(expected.x, 6);
		expect(grabbed.velocity).toBeCloseTo(expected.v, 6);
		expect(grabbed.value).toBeGreaterThan(0);
		expect(grabbed.value).toBeLessThan(600);
		// frozen there, and its end never fires
		expect(Number(/translate3d\(0, (-?[\d.]+)px/.exec(el.style.transform)?.[1])).toBeCloseTo(expected.x, 4);
		expect(animations[0]!.cancelled).toBe(true);
		animations[0]!.onfinish?.();
		expect(done).not.toHaveBeenCalled();
	});

	it("turns around without a jump: the reverse starts from the grabbed place and speed", () => {
		const el = element();
		const opening = runSpring([slide(el)], 600, 0, 0, SPRING_SHEET);
		animations[0]!.currentTime = 90;
		const live = opening.stop();
		// closing again, half-way through opening
		runSpring([slide(el)], live.value, 600, live.velocity, SPRING_SHEET);
		const reverse = animations[1]!.keyframes;
		expect(yOf(reverse[0]!)).toBeCloseTo(live.value, 6);
		// the first step goes on the way the view was going (toward 0) before it turns: no brick wall
		expect(yOf(reverse[1]!)).toBeLessThan(live.value);
		// no frame is further from the one before than the speed can explain
		const ys = reverse.map(yOf);
		const biggest = Math.max(...ys.slice(1).map((y, i) => Math.abs(y - ys[i]!)));
		expect(biggest).toBeLessThan(40);
		expect(ys.at(-1)).toBe(600);
	});

	it("hands the speed of a finger over to the spring", () => {
		const el = element();
		runSpring([slide(el)], 200, 600, 2400, SPRING_SHEET); // let go at 2400 px/s, heading for 600
		const ys = animations[0]!.keyframes.map(yOf);
		const firstStep = ys[1]! - ys[0]!;
		expect(firstStep / 0.012).toBeGreaterThan(2000); // px per second over the first 12 ms
		expect(firstStep / 0.012).toBeLessThan(3000);
	});

	it("falls back to arriving at once where there is no Web Animations", () => {
		vi.unstubAllGlobals();
		const el = document.createElement("div");
		const done = vi.fn();
		place([slide(el)], 500);
		expect(el.style.transform).toBe("translate3d(0, 500px, 0)");
		const motion: Motion = runSpring([slide(el)], 500, 0, 0, SPRING_SHEET, done);
		expect(done).toHaveBeenCalledOnce();
		expect(motion.stop()).toEqual({ value: 0, velocity: 0 });
		expect(el.style.transform).toBe("translate3d(0, 0px, 0)");
	});
});
