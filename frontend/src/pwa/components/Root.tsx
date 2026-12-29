import { useEffect, useRef, useState, type ReactNode } from "react";
import { TabActiveContext } from "../lib/tab-active";
import { Icon } from "./Icon";

/**
 * Een tabblad: een grote titel die bij het scrollen in de balk bovenaan komt te staan, en rechtsboven een plus
 * voor een nieuwe taak. Een tabblad blijft in leven (zijn plek en zijn gegevens blijven), maar vraagt je pc
 * niets terwijl het niet zichtbaar is.
 */
export function Root({ title, active, onNew, top, children }: { title: string; active: boolean; onNew: () => void; top: number; children: ReactNode }) {
	const [on, setOn] = useState(false);
	const scroller = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (top > 0) scroller.current?.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
	}, [top]);
	return (
		<section aria-hidden={!active || undefined} className="pwa-root" hidden={!active} inert={!active || undefined}>
			<header className="pwa-hd" data-on={on || undefined}>
				<span style={{ width: 44 }} />
				<span aria-hidden="true" className="pwa-hd-t">{title}</span>
				<button aria-label="Nieuwe taak" className="pwa-ib" onClick={onNew} type="button">
					<Icon name="plus" />
				</button>
			</header>
			<div
				className="pwa-sc"
				onScroll={(event) => {
					const next = event.currentTarget.scrollTop > 34;
					if (next !== on) setOn(next);
				}}
				ref={scroller}
			>
				<h1 className="pwa-big">{title}</h1>
				<TabActiveContext.Provider value={active}>{children}</TabActiveContext.Provider>
			</div>
		</section>
	);
}
