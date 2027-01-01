import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { standItemKey } from "../../renderer/lib/stand-model";
import { cardTransform, labelStrength, leftPlan, rightPlan, shortLabel, swipeVerdict, TILT } from "../lib/deck";
import { VelocityTracker } from "../lib/gesture";
import { autoLabel, autoTitle, firstLine } from "../lib/labels";
import { LinkScopeContext } from "../lib/open-context";
import { EDGE_PX } from "../lib/panel";
import { place, prefersReducedMotion, runFade, runSpring, SPRING_FLICK, SPRING_SMOOTH, type Motion, type Target } from "../lib/motion";
import { ago } from "../lib/time";
import { useSendFailure } from "../lib/undo-send";
import type { Wait } from "../lib/voor-jou";
import { FailureLine } from "./AnswerCard";
import { Mark } from "./Mark";
import { MessageText } from "./MessageText";

/** Wat de knoppen en de pijltjestoetsen met de kaart bovenaan doen: precies wat een veeg doet. */
export type DeckCardHandle = { trigger: (side: "right" | "left") => void };

/** Waar de kaart was en hoe snel hij ging toen hij losgelaten werd: daar begint zijn vlucht. */
export type Flight = { offset: number; velocity: number };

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
	/** "fly": de kaart gaat weg. "back": hij veert terug (er is niets te versturen, of er gaat iets open). */
	onSwipe: (side: "right" | "left") => "fly" | "back";
	/**
	 * Meteen bij het loslaten (niet pas als de kaart weg is): de actie gaat in de wacht en de volgende kaart is al te pakken.
	 * Geeft false als er niets is verstuurd: dan veert de kaart terug. De vlucht zelf speelt een `Flyer`.
	 */
	onFlown: (side: "right" | "left", flight: Flight) => boolean;
	onOpen: () => void;
};

const SLOP = 8;
export const FADE_MS = 160;
/** Ver genoeg buiten beeld om ook een gekantelde kaart helemaal weg te hebben. */
const flyTarget = (side: "right" | "left") => (side === "right" ? 1 : -1) * ((typeof window === "undefined" ? 400 : window.innerWidth) * 1.2 + 40);

/** De inhoud van een kaart: project, titel en uitleg. De kaart zelf en de vlucht van een weggegooide kaart tekenen hetzelfde. */
function DeckFace({ wait, now, detail }: { wait: Wait; now: number; detail: boolean }) {
	const item = wait.type === "item" ? wait.item : undefined;
	const auto = wait.type === "auto" ? wait.auto : undefined;
	const scope = useMemo(() => ({ sessionId: item?.sessionId || undefined }), [item?.sessionId]);
	const title = item ? item.title : autoTitle(auto!);
	const project = item ? item.projectName || item.projectId : auto?.projectName || auto?.projectId || "";
	return (
		<>
			<div className="pwa-pj">
				<Mark id={item?.projectId ?? auto?.projectId ?? ""} name={project} small />
				{[project, auto?.who].filter(Boolean).join(", ")}
				<time>{ago(item ? item.updatedAt : (auto?.since ?? undefined), now)}</time>
			</div>
			<h2>{title}</h2>
			{detail ? (
				<div className="pwa-dk-d pwa-card-d">
					<LinkScopeContext.Provider value={scope}>
						{item ? (item.detail ? <MessageText text={item.detail} /> : null) : <p>{firstLine(auto!.detail) || autoLabel(auto!)}</p>}
					</LinkScopeContext.Provider>
				</div>
			) : null}
		</>
	);
}

/**
 * Eén kaart van Doorlopen: het project, de titel en de uitleg, en een veeg naar rechts (doe het) of links (volgende keer).
 * De kaart volgt de vinger één op één, een worp telt op snelheid, en een afgebroken aanraking (een telefoontje, een tweede vinger,
 * een systeemgebaar) laat hem altijd terugveren. Een veeg die telt gaat meteen in de wacht; de kaart die wegvliegt is dan een `Flyer`
 * en de volgende ligt al klaar. Alleen `transform` en `opacity` bewegen. Begint de veeg aan de linkerrand, dan is die van iOS voor
 * "terug". Een veeg omhoog of omlaag laat een lange uitleg gewoon scrollen.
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
	const key = wait.key;
	const failure = useSendFailure(item ? standItemKey(item) : key);
	const right = useMemo(() => rightPlan(wait), [wait]);
	const left = useMemo(() => leftPlan(wait), [wait]);
	const title = wait.type === "item" ? wait.item.title : autoTitle(wait.auto);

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
		/** Eén kaart gaat maar één keer weg, hoe snel er ook wordt geveegd of getikt. */
		let committed = false;

		const width = () => el.offsetWidth || window.innerWidth || 1;
		const targets = (): Target[] => [{ el, frame: (value) => ({ transform: cardTransform(value, width()) }) }];
		const showTags = (value: number) => {
			const strength = labelStrength(value, width());
			// Het label blijft rechtop terwijl de kaart kantelt.
			const upright = `rotate(${-(value / width()) * TILT}deg)`;
			for (const [tag, shown] of [[tagRight.current, value > 0], [tagLeft.current, value < 0]] as const) {
				if (!tag) continue;
				tag.style.opacity = shown ? String(strength) : "0";
				tag.style.transform = upright;
			}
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
		/** De veeg telt: de actie gaat nu in de wacht. De vlucht van de kaart is van de `Flyer`, hier is de kaart klaar. */
		const commit = (side: "right" | "left", velocity: number) => {
			if (committed) return;
			if (!latest.current.onFlown(side, { offset, velocity })) return springBack(0);
			committed = true;
			release();
		};

		const onStart = (event: TouchEvent) => {
			const touch = event.touches[0];
			const target = event.target as Element | null;
			if (committed || !touch || !target) return;
			// Een tweede vinger neemt de aanraking af: dan kiest niemand iets.
			if (event.touches.length !== 1) return void abandon();
			// De linkerrand is van iOS, voor "terug". Velden en wat zelf zijwaarts scrolt zijn van hen.
			if (touch.clientX < EDGE_PX || target.closest("input, textarea, select, [data-no-deck-swipe]")) return void (intent = "ignore");
			// Vangen: een kaart die terugveert stopt waar hij is en volgt de vinger weer.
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
		/** Geen keuze gemaakt: de kaart veert terug en er gebeurt niets. */
		const cancelled = () => {
			start = undefined;
			intent = "undecided";
			if (latest.current.gone) {
				fade = runFade(el, 1, 0, FADE_MS, () => {
					fade = undefined;
					release();
				});
				return;
			}
			springBack(0);
		};
		/** Een tweede vinger: de eerste aanraking telt niet meer. Een veeg die bezig was veert terug, anders gebeurt er niets. */
		const abandon = () => {
			if (start && intent === "swipe") return cancelled();
			start = undefined;
			intent = "ignore";
		};
		const onMove = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (!start || !touch || intent === "ignore" || intent === "scroll" || committed) return;
			if (event.touches.length !== 1) return void abandon();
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
			if (!begun || committed) return;
			if (was !== "swipe") {
				// Een tik of een scroll: de kaart blijft waar hij was.
				if (!motion) release();
				return;
			}
			// Een afgebroken aanraking is geen loslaten: de kaart veert altijd terug, hoe ver hij ook was.
			if (event.type === "touchcancel") return cancelled();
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
			if (latest.current.onSwipe(verdict) === "fly") commit(verdict, velocity);
			else springBack(velocity);
		};

		const handle: DeckCardHandle = {
			trigger: (side) => {
				if (committed || fade || latest.current.gone) return;
				// Een kaart die nog terugveert wordt eerst stilgezet waar hij is.
				if (motion) {
					offset = motion.stop().value;
					motion = undefined;
				}
				if (latest.current.onSwipe(side) === "fly") commit(side, 0);
				else if (!prefersReducedMotion()) {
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
			<DeckFace detail={active} now={now} wait={wait} />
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

/**
 * Een kaart die is weggegooid, op weg naar buiten beeld. Hij is niets meer waard (de actie is al in de wacht en "Ongedaan maken"
 * zet de kaart terug), hij is alleen nog te zien en kan niet worden aangeraakt. Met minder beweging vervaagt hij kort.
 */
export function Flyer({ wait, now, side, flight, onDone }: { wait: Wait; now: number; side: "right" | "left"; flight: Flight; onDone: () => void }) {
	const el = useRef<HTMLElement>(null);
	const done = useRef(onDone);
	done.current = onDone;
	useLayoutEffect(() => {
		const node = el.current;
		if (!node) return;
		const width = node.offsetWidth || window.innerWidth || 1;
		const targets: Target[] = [{ el: node, frame: (value) => ({ transform: cardTransform(value, width) }) }];
		// Begin precies waar de vinger losliet, ook in het eerste beeld.
		place(targets, flight.offset);
		if (prefersReducedMotion()) {
			const fade = runFade(node, 1, 0, FADE_MS, () => done.current());
			return () => fade.stop();
		}
		const motion = runSpring(targets, flight.offset, flyTarget(side), flight.velocity, SPRING_SMOOTH, () => done.current());
		return () => void motion.stop();
		// Eén vlucht per kaart: wat later verandert doet er niet toe.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);
	return (
		<article aria-hidden="true" className="pwa-dk-card" data-flying={side} inert ref={el}>
			<DeckFace detail now={now} wait={wait} />
		</article>
	);
}
