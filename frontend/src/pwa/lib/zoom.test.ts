import { describe, expect, it } from "vitest";
import { clampScale, MAX_SCALE, panView, pinchView, START_VIEW, toggleZoom } from "./zoom";

describe("pinch zoom", () => {
	it("scales with how far the fingers spread, never below 1 or above the cap", () => {
		const from: [{ x: number; y: number }, { x: number; y: number }] = [{ x: 100, y: 100 }, { x: 200, y: 100 }];
		expect(pinchView(START_VIEW, from, [{ x: 50, y: 100 }, { x: 250, y: 100 }]).scale).toBeCloseTo(2);
		expect(pinchView(START_VIEW, from, [{ x: 140, y: 100 }, { x: 160, y: 100 }])).toEqual(START_VIEW);
		expect(pinchView(START_VIEW, from, [{ x: 0, y: 100 }, { x: 1000, y: 100 }]).scale).toBe(MAX_SCALE);
		expect(clampScale(0.2)).toBe(1);
	});

	it("follows the middle of the fingers", () => {
		const view = pinchView(START_VIEW, [{ x: 100, y: 100 }, { x: 200, y: 100 }], [{ x: 150, y: 140 }, { x: 250, y: 140 }]);
		expect(view).toMatchObject({ scale: 1, x: 0, y: 0 });
		const zoomed = pinchView({ scale: 2, x: 0, y: 0 }, [{ x: 100, y: 100 }, { x: 200, y: 100 }], [{ x: 150, y: 140 }, { x: 250, y: 140 }]);
		expect(zoomed).toMatchObject({ scale: 2, x: 50, y: 40 });
	});

	it("drags only when zoomed in, and a double tap toggles", () => {
		expect(panView(START_VIEW, { x: 0, y: 0 }, { x: 30, y: 30 })).toEqual(START_VIEW);
		expect(panView({ scale: 3, x: 5, y: 5 }, { x: 0, y: 0 }, { x: 30, y: -10 })).toEqual({ scale: 3, x: 35, y: -5 });
		expect(toggleZoom(START_VIEW).scale).toBeGreaterThan(1);
		expect(toggleZoom({ scale: 2, x: 4, y: 4 })).toEqual(START_VIEW);
	});
});
