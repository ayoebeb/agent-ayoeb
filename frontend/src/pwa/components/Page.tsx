import { useEffect, useContext, type ReactNode, type RefObject } from "react";
import { useBackToClose } from "../lib/back";
import { PageContext } from "../lib/nav";
import { usePanel } from "../lib/panel";
import { Icon } from "./Icon";

/**
 * Een scherm dat van rechts komt. Veeg er overal op naar rechts om terug te gaan; de pagina eronder
 * schuift mee, en alles volgt je vinger met je snelheid. Onderdelen: `header` (met de terugknop) en de inhoud.
 */
export function Page({ label, title, right, who, children, scroll = true }: { label: string; title?: ReactNode; right?: ReactNode; who?: ReactNode; children: ReactNode; scroll?: boolean }) {
	const slot = useContext(PageContext);
	if (!slot) throw new Error("Page staat buiten de stapel");
	const panel = usePanel({ kind: "push", onClose: slot.remove, under: slot.underOf });
	useBackToClose(true, panel.closeFromHistory);
	const { register } = slot;
	useEffect(() => {
		register(panel.close, panel.panelRef.current);
		return () => register(undefined, null);
	}, [register, panel.close, panel.panelRef]);

	return (
		<>
			<div aria-hidden="true" className="pwa-dim" ref={panel.scrimRef as RefObject<HTMLDivElement>} />
			<section aria-label={label} aria-modal="true" className="pwa-pg" inert={slot.covered || undefined} ref={panel.panelRef as RefObject<HTMLElement>} role="dialog">
				<div className="pwa-in">
					<header className="pwa-hd">
						<button aria-label="Terug" className="pwa-ib" onClick={panel.close} type="button">
							<Icon name="back" />
						</button>
						{who ?? <span className="pwa-hd-t">{title}</span>}
						{right ?? <span style={{ width: 44 }} />}
					</header>
					{scroll ? <div className="pwa-sc">{children}</div> : children}
				</div>
			</section>
		</>
	);
}
