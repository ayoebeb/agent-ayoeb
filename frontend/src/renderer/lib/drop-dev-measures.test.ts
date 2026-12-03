import { afterEach, expect, test, vi } from "vitest";
import { dropRecordedMeasures } from "./drop-dev-measures";

afterEach(() => vi.unstubAllGlobals());

test("clears stored measures whenever new ones are recorded", () => {
	let deliver = () => {};
	const observe = vi.fn();
	vi.stubGlobal(
		"PerformanceObserver",
		class {
			constructor(callback: () => void) {
				deliver = callback;
			}
			observe = observe;
		},
	);
	const clear = vi.spyOn(performance, "clearMeasures");

	dropRecordedMeasures();
	expect(observe).toHaveBeenCalledWith({ entryTypes: ["measure"] });
	deliver();
	expect(clear).toHaveBeenCalled();
	clear.mockRestore();
});

test("does nothing without PerformanceObserver", () => {
	vi.stubGlobal("PerformanceObserver", undefined);
	expect(() => dropRecordedMeasures()).not.toThrow();
});
