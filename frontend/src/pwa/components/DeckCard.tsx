import { useEffect, useMemo, useRef, type RefObject } from "react";
import { standItemKey } from "../../renderer/lib/stand-model";
import { labelStrength, leftPlan, rightPlan, shortLabel, swipeVerdict } from "../lib/deck";
import { VelocityTracker } from "../lib/gesture";
import { autoLabel, autoTitle, firstLine } from "../lib/labels";
import { LinkScopeContext } from "../lib/open-context";
import { EDGE_PX } from "../lib/panel";
import { prefersReducedMotion, place, runFade, runSpring, SPRING_FLICK, SPRING_SMOOTH, type Motion, type Target } from "../lib/motion";
import { ago } from "../lib/time";
import { useSendFailure } from "../lib/undo-send";
import type { Wait } from "../lib/voor-jou";
import { FailureLine } from "./AnswerCard";
import { Mark } from "./Mark";
import { MessageText } from "./MessageText";

/** Wat de knoppen en de pijltjestoetsen met de kaart bovenaan doen: precies wat een veeg doet. */
export type DeckCardHandle = { trigger: (side: "right" | "left") => void };

export type DeckCardProps = {
	wait: Wait;
	now: number;
	/** 0 is de kaart in je hand; de volgende liggen eronder. */
	index: number;
	position: number;
	total: number;
	/** De kaart is intussen op de pc afgehandeld. Hij blijft in je hand tot je loslaat. */
	gone: boolean;
	/** Brengt de aandacht (en de schermlezer) naar deze kaart zodra hij bovenaan komt. */
	announce: boolean;
	handle: RefObject<DeckCardHandle | null>;
	onHold: (key: string | undefined) => void;
	/** "fly": de kaart vliegt weg, daarna `onFlown`. "back": hij veert terug (er is niets te versturen, of er gaat iets open). */
	onSwipe: (side: "right" | "left") => "fly" | "back";
	/** De kaart is weg van het scherm. Geeft false als er niets is verstuurd: dan komt de kaart terug. */
	onFlown: (side: "right" | "left") => boolean;
	onOpen: () => void;
};

/** Hoeveel graden de kaart kantelt als hij één schermbreedte is versleept. */
const TILT = 7;
const SLOP = 8;
const FADE_MS = 160;

/**
 * Eén kaart van Doorlopen: het project, de titel en de uitleg, en een veeg naar rechts (doe het) of links (volgende keer).
 * De kaart volgt de vinger één op één, een worp telt op snelheid, en hij is te vangen terwijl hij nog vliegt. Alleen `transform`
 * en `opacity` bewegen. Begint de veeg aan de linkerrand, dan is die van iOS voor "terug". Een veeg omhoog of omlaag
 * laat een lange uitleg gewoon scrollen.
 */
export function DeckCard(props: DeckCardProps) {
	const { wait, now, index, position, total, gone, announce } = props;
	const active = index === 0;
	const card = useRef<HTMLElement>(null);
	const tagRight = useRef<HTMLDivElement>(null);
	const tagLeft = useRef<HTMLDivElement>(null);
	const latest = useRef(props);
	latest.current = props;
	const item = wait.type === "item" ? wait.item : undefined;
	const auto = wait.type === "auto" ? wait.auto : undefined;
	const key = wait.key;
	const failure = useSendFailure(item ? standItemKey(item) : key);
	const right = useMemo(() => rightPlan(wait), [wait]);
	const left = useMemo(() => leftPlan(wait), [wait]);
	const scope = useMemo(() => ({ sessionId: item?.sessionId || undefined }), [item?.sessionId]);
	const title = item ? item.title : autoTitle(auto!);
	const project = item ? item.projectName || item.projectId : (auto?.projectName || auto?.projectId || "");

	// Aandacht naar de nieuwe kaart: de schermlezer leest zijn naam en de plek in het stapeltje voor.
	useEffect(() => {
		if (active && announce) card.current?.focus({ preventScroll: true });
	}, [active, announce, key]);

	useEffect(() => {
		const el = card.current;
		if (!active || !el) return;
		const tracker = new VelocityTracker();
		let motion: Motion | undefined;
		let fade: { stop: () => void } | undefined;
		let start: { x: number; y: number; base: number } | undefined;
		let intent: "undecided" | "swipe" | "scroll" | "ignore" = "undecided";
		let offset = 0;

		const width = () => el.offsetWidth || window.innerWidth || 1;
		const targets = (): Target[] => [{ el, frame: (value) => ({ transform: value === 0 ? "translate3d(0,0,0)" : `translate3d(${value}px,0,0) rotate(${(value / width()) * TILT}deg)` }) }];
		const showTags = (value: number) => {
			const strength = labelStrength(value, width());
			if (tagRight.current) tagRight.current.style.opacity = value > 0 ? String(strength) : "0";
			if (tagLeft.current) tagLeft.current.style.opacity = value < 0 ? String(strength) : "0";
		};
		const put = (value: number) => {
			offset = value;
			place(targets(), value);
			showTags(value);
		};
		const release = () => latest.current.onHold(undefined);
		const rest = () => {
			motion = undefined;
			put(0);
			release();
		};
		const springBack = (velocity: number) => {
			if (prefersReducedMotion()) return rest();
			motion = runSpring(targets(), offset, 0, velocity, SPRING_FLICK, rest);
			// De labels verdwijnen mee met de kaart.
			showTags(0);
		};
		const finishFlight = (side: "right" | "left") => {
			motion = undefined;
			fade = undefined;
			const sent = latest.current.onFlown(side);
			if (sent) return release();
			// Er is niets verstuurd (bijvoorbeeld omdat de pc net weg was): de kaart komt terug.
			if (prefersReducedMotion()) {
				el.style.opacity = "1";
				return rest();
			}
			motion = runSpring(targets(), offset, 0, 0, SPRING_SMOOTH, rest);
		};
		const flyOut = (side: "right" | "left", velocity: number) => {
			const sign = side === "right" ? 1 : -1;
			const target = sign * (window.innerWidth * 1.2 + 40);
			if (prefersReducedMotion()) {
				// Minder beweging: een korte fade in plaats van een vlucht.
				fade = runFade(el, 1, 0, FADE_MS, () => finishFlight(side));
				return;
			}
			motion = runSpring(targets(), offset, target, velocity, SPRING_SMOOTH, () => {
				offset = target;
				finishFlight(side);
			});
		};

		const onStart = (event: TouchEvent) => {
			const touch = event.touches[0];
			const target = event.target as Element | null;
			if (!touch || event.touches.length !== 1 || !target) return;
			// De linkerrand is van iOS, voor "terug". Velden en wat zelf zijwaarts scrolt zijn van hen.
			if (touch.clientX < EDGE_PX || target.closest("input, textarea, select, [data-no-deck-swipe]")) return void (intent = "ignore");
			// Vangen: een kaart in de vlucht (of die terugveert) stopt waar hij is en volgt de vinger weer.
			if (motion) {
				offset = motion.stop().value;
				motion = undefined;
			}
			if (fade) {
				fade.stop();
				fade = undefined;
				el.style.opacity = "1";
			}
			intent = "undecided";
			start = { x: touch.clientX, y: touch.clientY, base: offset };
			tracker.reset();
			tracker.push(event.timeStamp, touch.clientX);
			latest.current.onHold(key);
		};
		const onMove = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (!start || !touch || intent === "ignore" || intent === "scroll") return;
			const dx = touch.clientX - start.x;
			const dy = touch.clientY - start.y;
			if (intent === "undecided") {
				if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
				// Een kaart die je ving is al een veeg. Anders beslist de richting: zijwaarts is een veeg, omhoog of omlaag scrolt de uitleg.
				intent = start.base !== 0 || Math.abs(dx) > Math.abs(dy) ? "swipe" : "scroll";
				if (intent === "scroll") return;
			}
			if (event.cancelable) event.preventDefault();
			tracker.push(event.timeStamp, touch.clientX);
			put(start.base + dx);
		};
		const onEnd = (event: TouchEvent) => {
			const was = intent;
			const begun = start;
			start = undefined;
			intent = "undecided";
			if (!begun) return;
			if (was !== "swipe") {
				// Een tik of een scroll: de kaart blijft waar hij was.
				if (!motion) release();
				return;
			}
			// Een afgebroken aanraking (de browser nam hem over, of er kwam een melding) is geen loslaten: de kaart veert altijd terug.
			if (event.type === "touchcancel" && !latest.current.gone) return springBack(0);
			const velocity = tracker.velocity(event.timeStamp);
			if (latest.current.gone) {
				// De kaart is intussen op de pc afgehandeld: er wordt niets mee gedaan, hij verdwijnt rustig.
				fade = runFade(el, 1, 0, FADE_MS, () => {
					fade = undefined;
					release();
				});
				return;
			}
			const verdict = swipeVerdict({ offset, velocity, width: width() });
			if (verdict === "stay") return springBack(velocity);
			const side = verdict;
			if (latest.current.onSwipe(side) === "fly") flyOut(side, velocity);
			else springBack(velocity);
		};

		// Een tik op de kaart opent hem; een veeg (ook een afgebroken) niet.
		const handle: DeckCardHandle = {
			trigger: (side) => {
				if (motion || fade || latest.current.gone) return;
				if (latest.current.onSwipe(side) === "fly") {
					latest.current.onHold(key);
					flyOut(side, 0);
				} else if (!prefersReducedMotion()) {
					// De kaart maakt een klein gebaar naar de kant, zodat je ziet dat er iets gebeurt.
					offset = (side === "right" ? 1 : -1) * 22;
					showTags(offset);
					motion = runSpring(targets(), offset, 0, 0, SPRING_FLICK, rest);
				}
			},
		};
		props.handle.current = handle;

		el.addEventListener("touchstart", onStart, { passive: true });
		el.addEventListener("touchmove", onMove, { passive: false });
		el.addEventListener("touchend", onEnd);
		el.addEventListener("touchcancel", onEnd);
		return () => {
			el.removeEventListener("touchstart", onStart);
			el.removeEventListener("touchmove", onMove);
			el.removeEventListener("touchend", onEnd);
			el.removeEventListener("touchcancel", onEnd);
			if (props.handle.current === handle) props.handle.current = null;
			motion?.stop();
			fade?.stop();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- alles wat verandert gaat door `latest`
	}, [active, key]);

	return (
		<article
			aria-hidden={active ? undefined : true}
			aria-label={`Kaart ${position} van ${total}: ${title}`}
			className="pwa-dk-card"
			data-active={active || undefined}
			data-gone={gone || undefined}
			data-no-swipe
			inert={active ? undefined : true}
			onClick={() => active && props.onOpen()}
			onKeyDown={(event) => {
				if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
					event.preventDefault();
					props.onOpen();
				}
			}}
			ref={card}
			role="group"
			tabIndex={active ? -1 : undefined}
		>
			<div className="pwa-pj">
				<Mark id={item?.projectId ?? auto?.projectId ?? ""} name={project} small />
				{[project, auto?.who].filter(Boolean).join(", ")}
				<time>{ago(item ? item.updatedAt : (auto?.since ?? undefined), now)}</time>
			</div>
			<h2>{title}</h2>
			{active ? (
				<div className="pwa-dk-d pwa-card-d">
					<LinkScopeContext.Provider value={scope}>
						{item ? (item.detail ? <MessageText text={item.detail} /> : null) : <p>{firstLine(auto!.detail) || autoLabel(auto!)}</p>}
					</LinkScopeContext.Provider>
				</div>
			) : null}
			{failure ? <FailureLine failure={failure} itemKey={item ? standItemKey(item) : key} /> : null}
			{gone ? <p className="pwa-small pwa-dk-gone">Deze kaart is intussen afgehandeld.</p> : null}
			<div aria-hidden="true" className="pwa-dk-tag" data-side="right" ref={tagRight}>
				{right.kind === "answer" ? <small>Antwoord</small> : null}
				{shortLabel(right.label)}
			</div>
			<div aria-hidden="true" className="pwa-dk-tag" data-side="left" ref={tagLeft}>
				{shortLabel(left.label)}
			</div>
		</article>
	);
}
