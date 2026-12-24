import { describe, expect, it } from "vitest";
import { dragIntent, project, rubberband, shouldDismiss, sheetOffset, VelocityTracker } from "./gesture";

describe("rubberband", () => {
	it("gives nothing for no overshoot and follows less and less the further out", () => {
		expect(rubberband(0, 600)).toBe(0);
		const steps = [20, 60, 120, 240, 480].map((pull) => rubberband(pull, 600));
		for (let i = 1; i < steps.length; i++) {
			expect(steps[i]!).toBeGreaterThan(steps[i - 1]!);
			// the share of the finger's movement that the view follows keeps falling
			expect(steps[i]! / [20, 60, 120, 240, 480][i]!).toBeLessThan(steps[i - 1]! / [20, 60, 120, 240, 480][i - 1]!);
		}
	});

	it("never reaches the size of the view, and is symmetric", () => {
		expect(rubberband(100_000, 600)).toBeLessThan(600);
		expect(rubberband(-80, 600)).toBeCloseTo(-rubberband(80, 600), 10);
	});
});

describe("project", () => {
	it("is where a flick comes to rest: nothing for a finger at rest, far for a fast one", () => {
		expect(project(0)).toBe(0);
		expect(project(1000)).toBeCloseTo(499, 0);
		expect(project(-1000)).toBeCloseTo(-499, 0);
		expect(project(2000)).toBeCloseTo(2 * project(1000), 6);
	});
});

describe("VelocityTracker", () => {
	it("reads the speed of the last moments in units per second", () => {
		const tracker = new VelocityTracker();
		for (let t = 0; t <= 80; t += 16) tracker.push(t, t * 1.5); // 1.5 px per ms
		expect(tracker.velocity()).toBeCloseTo(1500, 0);
	});

	it("forgets what happened before the window", () => {
		const tracker = new VelocityTracker(100);
		tracker.push(0, 0);
		tracker.push(20, 400); // a fast start
		for (let t = 40; t <= 400; t += 40) tracker.push(t, 400); // then the finger rests
		expect(tracker.velocity()).toBe(0);
	});

	it("is zero when the finger rested before it lifted, however fast it was before", () => {
		const tracker = new VelocityTracker(100);
		tracker.push(0, 0);
		tracker.push(30, 300);
		expect(tracker.velocity(60)).toBeGreaterThan(5000);
		expect(tracker.velocity(500)).toBe(0);
	});

	it("is zero with fewer than two samples, and after a reset", () => {
		const tracker = new VelocityTracker();
		expect(tracker.velocity()).toBe(0);
		tracker.push(0, 0);
		expect(tracker.velocity()).toBe(0);
		tracker.push(10, 100);
		tracker.reset();
		expect(tracker.velocity()).toBe(0);
	});
});

describe("dragIntent: a sheet or the scroll inside it", () => {
	const base = { scrollTop: 0, fromHandle: false };
	it("waits until the finger has moved a little", () => {
		expect(dragIntent({ ...base, dx: 2, dy: 5 })).toBe("undecided");
	});
	it("takes a pull down when the content is at its top", () => {
		expect(dragIntent({ ...base, dx: 1, dy: 14 })).toBe("drag");
	});
	it("leaves a pull down to the scroll when the content is scrolled", () => {
		expect(dragIntent({ ...base, scrollTop: 120, dx: 1, dy: 14 })).toBe("scroll");
	});
	it("leaves a push up to the scroll even at the top", () => {
		expect(dragIntent({ ...base, dx: 1, dy: -14 })).toBe("scroll");
	});
	it("takes any vertical pull on the handle, scrolled content or not", () => {
		expect(dragIntent({ scrollTop: 300, fromHandle: true, dx: 0, dy: -12 })).toBe("drag");
	});
	it("ignores a sideways movement", () => {
		expect(dragIntent({ ...base, dx: 30, dy: 10 })).toBe("ignore");
	});
});

describe("shouldDismiss: closing from where the sheet would come to rest", () => {
	const size = 600;
	it("stays when it was pulled a little and let go slowly", () => {
		expect(shouldDismiss({ offset: 90, velocity: 0, size })).toBe(false);
	});
	it("closes when it was dragged past the middle and let go", () => {
		expect(shouldDismiss({ offset: 380, velocity: 0, size })).toBe(true);
	});
	it("closes from a short pull with a fast flick down", () => {
		expect(shouldDismiss({ offset: 60, velocity: 1800, size })).toBe(true);
	});
	it("stays from far down when the finger flicks back up", () => {
		expect(shouldDismiss({ offset: 420, velocity: -900, size })).toBe(false);
	});
	it("counts where a medium flick would carry it, not only where it is", () => {
		expect(shouldDismiss({ offset: 150, velocity: 400, size })).toBe(true);
		expect(shouldDismiss({ offset: 150, velocity: 100, size })).toBe(false);
	});
});

describe("sheetOffset", () => {
	it("follows a pull down one to one and resists a pull up", () => {
		expect(sheetOffset(200, 600)).toBe(200);
		expect(sheetOffset(-200, 600)).toBeLessThan(0);
		expect(Math.abs(sheetOffset(-200, 600))).toBeLessThan(120);
	});
});
