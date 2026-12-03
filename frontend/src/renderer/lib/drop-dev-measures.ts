/**
 * React's development build records a `performance.measure` for every
 * re-rendered component whose props changed, with the prop values attached, and
 * never clears them. The page keeps each entry until it is reloaded, so a
 * window that stays open grows without limit. A DevTools performance recording
 * captures the measures as they happen, so dropping the stored copy loses
 * nothing there.
 */
export function dropRecordedMeasures(): void {
	if (typeof PerformanceObserver === "undefined") return;
	new PerformanceObserver(() => performance.clearMeasures()).observe({ entryTypes: ["measure"] });
}
