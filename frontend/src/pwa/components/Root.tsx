import { useEffect, useRef, useState, type ReactNode } from "react";
import { TabActiveContext } from "../lib/tab-active";
import { Icon, type IconName } from "./Icon";

/**
 * Een tabblad: een grote titel die bij het scrollen in de balk bovenaan komt te staan, en rechtsboven een plus
 * voor een nieuwe taak. Een tabblad blijft in leven (zijn plek en zijn gegevens blijven), maar vraagt je pc
 * niets terwijl het niet zichtbaar is.
 */
export function Root({
	title,
	active,
	onNew,
	top,
	action,
	fill = false,
	children,
}: {
	title: string;
	active: boolean;
	onNew: () => void;
	top: number;
	/** Een eigen knop rechtsboven in plaats van de plus voor een nieuwe taak. */
	action?: { label: string; icon: IconName; onClick: () => void };
	/** Het tabblad vult het scherm en scrolt zelf (een chat met zijn invoervak onderaan); de titel blijft staan. */
	fill?: boolean;
	children: ReactNode;
}) {
	const [on, setOn] = useState(false);
	const scroller = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (top > 0) scroller.current?.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
	}, [top]);
	return (
		<section aria-hidden={!active || undefined} className="pwa-root" data-fill={fill || undefined} hidden={!active} inert={!active || undefined}>
			<header className="pwa-hd" data-on={on || undefined}>
				<span style={{ width: 44 }} />
				<span aria-hidden="true" className="pwa-hd-t">{title}</span>
				<button aria-label={action?.label ?? "Nieuwe taak"} className="pwa-ib" onClick={action?.onClick ?? onNew} type="button">
					<Icon name={action?.icon ?? "plus"} />
				</button>
			</header>
			{fill ? (
				<>
					<h1 className="pwa-big">{title}</h1>
					<div className="pwa-fill">
						<TabActiveContext.Provider value={active}>{children}</TabActiveContext.Provider>
					</div>
				</>
			) : (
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
			)}
		</section>
	);
}
