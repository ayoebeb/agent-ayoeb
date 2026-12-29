import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

export type Chip<T extends string> = { id: T; label: string; count: number };

const FADE_PX = 28;

/** The chips to show: one with nothing in it is left out, unless it is the one chosen (then its "Nothing in ..." line has to stay reachable). */
export function visibleChips<T extends string>(chips: Chip<T>[], value: T | null): Chip<T>[] {
	return chips.filter((chip) => chip.count > 0 || chip.id === value);
}

/**
 * A row of filter chips that scrolls sideways. The edge that has more behind it
 * fades, so a half-cut chip reads as "more this way"; the chosen chip is brought
 * into view when it changes. "All" is the first chip; choosing it again, or the
 * chosen chip, goes back to All.
 */
export function FilterChips<T extends string>({ label, all, chips, value, onChange }: { label: string; all: { label: string; count: number }; chips: Chip<T>[]; value: T | null; onChange: (value: T | null) => void }) {
	const scroller = useRef<HTMLDivElement>(null);
	const [fade, setFade] = useState({ start: false, end: false });

	const measure = useCallback(() => {
		const node = scroller.current;
		if (!node) return;
		const start = node.scrollLeft > 1;
		const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
		setFade((current) => (current.start === start && current.end === end ? current : { start, end }));
	}, []);

	useEffect(() => {
		measure();
		const node = scroller.current;
		if (!node || typeof ResizeObserver === "undefined") return;
		const watcher = new ResizeObserver(measure);
		watcher.observe(node);
		return () => watcher.disconnect();
	}, [measure, chips.length]);

	useEffect(() => {
		scroller.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView?.({ block: "nearest", inline: "center" });
	}, [value]);

	const style = { "--fade-start": `${fade.start ? FADE_PX : 0}px`, "--fade-end": `${fade.end ? FADE_PX : 0}px` } as CSSProperties;
	return (
		<div aria-label={label} className="pwa-tabs" onScroll={measure} ref={scroller} role="group" style={style}>
			<button aria-pressed={value === null} className="pwa-tab-text" onClick={() => onChange(null)} type="button">
				{all.label} <span className="pwa-chip-count">{all.count}</span>
			</button>
			{chips.map((chip) => (
				<button aria-pressed={value === chip.id} className="pwa-tab-text" key={chip.id} onClick={() => onChange(value === chip.id ? null : chip.id)} type="button">
					{chip.label} <span className="pwa-chip-count">{chip.count}</span>
				</button>
			))}
		</div>
	);
}
