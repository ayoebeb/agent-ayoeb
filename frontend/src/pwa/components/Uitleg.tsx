import { useEffect, useMemo, useRef, useState } from "react";
import { standItemKey, type StandItem } from "../../renderer/lib/stand-model";
import { useExplanation } from "../lib/explanation";
import { LinkScopeContext } from "../lib/open-context";
import { MessageText } from "./MessageText";

/** Zo hoog (in regels tekst) de uitleg eerst is; daarna "Toon meer". Een lange uitleg valt je niet in één keer op. */
const COLLAPSED_REM = 14;

/** "Uitleg": wat de orchestrator in de chat schreef bij deze kaart, zoals het bureaublad het laat zien. De chat is al een tik weg met "Naar de chat" op de kaart. */
export function Uitleg({ item }: { item: StandItem }) {
	const explanation = useExplanation(item);
	const scope = useMemo(() => ({ sessionId: item.sourceSessionId || item.sessionId || undefined }), [item.sourceSessionId, item.sessionId]);
	const content = useRef<HTMLDivElement>(null);
	const [long, setLong] = useState(false);
	const [full, setFull] = useState(false);
	const found = explanation.status === "found";
	// De tekst komt rustig binnen (de opmaak wordt pas geladen): meten zodra de hoogte verandert.
	useEffect(() => {
		const node = content.current;
		if (!node) return;
		const measure = () => {
			const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
			setLong(node.offsetHeight > COLLAPSED_REM * rem + 1);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [found]);
	return (
		<section aria-labelledby={`uitleg-${standItemKey(item)}`} className="pwa-uitleg" data-card-explanation={standItemKey(item)}>
			<h2 className="pwa-h2" id={`uitleg-${standItemKey(item)}`}>
				Uitleg
			</h2>
			<div className="pwa-gr pwa-uitleg-box">
				{explanation.status === "found" ? (
					<>
						<div className="pwa-card-d pwa-uitleg-t" data-full={full || undefined}>
							<div ref={content}>
								<LinkScopeContext.Provider value={scope}>
									<MessageText text={explanation.text} />
								</LinkScopeContext.Provider>
							</div>
						</div>
						{long ? (
							<button aria-expanded={full} className="pwa-ln" onClick={() => setFull(!full)} type="button">
								{full ? "Toon minder" : "Toon meer"}
							</button>
						) : null}
					</>
				) : (
					<p className="pwa-small" role="status">
						{explanation.status === "loading" ? "De uitleg wordt opgehaald…" : "De uitleg is niet meer te vinden. Open de chat om het gesprek te lezen."}
					</p>
				)}
			</div>
		</section>
	);
}
