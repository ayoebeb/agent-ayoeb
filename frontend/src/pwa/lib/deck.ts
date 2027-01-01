import { isStandQuestion, standCategory, type StandItem } from "../../renderer/lib/stand-model";
import { project } from "./gesture";
import type { Wait } from "./voor-jou";

// De regels van Doorlopen: wat een veeg naar rechts of naar links doet, en wanneer een veeg telt.
// Zuivere functies, zodat elke regel zonder scherm te testen is.
//
// Rechts betekent "doe het nu", maar nooit iets wat je niet kunt zien of moeilijk kunt terugdraaien:
//  - een kaart met een aanbevolen keuze: die keuze wordt het antwoord (met "Ongedaan maken"), en het label zegt welke;
//  - een kaart die "Weet je het zeker?" vraagt: altijd eerst die vraag, een veeg maakt hem nooit af;
//  - een test of iets zelf doen: de kaart gaat open met de stappen, want een veeg zegt niet dat het gedaan is;
//  - keuzes zonder aanbeveling, of een vraag in woorden: de kaart gaat open, want er wordt nooit een antwoord geraden;
//  - wat het systeem zelf vraagt (goedkeuren, limiet, Autopilot): de kaart gaat open, er wordt niets per veeg goedgekeurd.

export type RightPlan =
	/** De aanbevolen keuze wordt het antwoord. `confirm`: eerst "Weet je het zeker?". */
	| { kind: "answer"; option: number; label: string; confirm: boolean }
	/** De kaart gaat open. `label` zegt wat je daar kunt doen. */
	| { kind: "open"; label: string };

export type LeftPlan = { kind: "postpone"; label: string } | { kind: "skip"; label: string };

/** Hoe lang een label op de kaart mag zijn voordat het wordt afgekapt: de knop en het scherm noemen de keuze zelf wel helemaal. */
const LABEL_MAX = 34;

export const shortLabel = (text: string): string => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > LABEL_MAX ? `${line.slice(0, LABEL_MAX - 1).trimEnd()}…` : line;
};

/** Wat een veeg naar rechts met deze kaart doet. */
export function rightPlan(wait: Wait): RightPlan {
	if (wait.type === "auto") return { kind: "open", label: "Openen" };
	const item = wait.item;
	const category = standCategory(item);
	// Een test of iets zelf doen wordt nooit per veeg afgevinkt, ook niet als er een keuze bij staat.
	if (category === "test") return { kind: "open", label: "Bekijk de stappen" };
	if (category === "do") return { kind: "open", label: "Bekijk de stappen" };
	if (item.options.length === 0) return { kind: "open", label: isStandQuestion(item) ? "Typ je antwoord" : "Openen" };
	const recommended = item.options.findIndex((option) => option.recommended);
	if (recommended < 0) return { kind: "open", label: "Kies zelf" };
	return { kind: "answer", option: recommended, label: item.options[recommended]!.label, confirm: Boolean(item.confirm) };
}

/** Wat een veeg naar links met deze kaart doet: bewaren voor de volgende keer, of (bij wat het systeem zelf vraagt) alleen nu overslaan. */
export function leftPlan(wait: Wait): LeftPlan {
	return wait.type === "item" ? { kind: "postpone", label: "Volgende keer" } : { kind: "skip", label: "Nu overslaan" };
}

export type Verdict = "right" | "left" | "stay";

/** Een veeg korter dan dit (px) is nooit een worp, hoe snel ook. */
const MIN_FLICK_OFFSET = 24;
/** Sneller dan dit (px/s) in de richting van de veeg telt als een worp. */
export const FLICK_SPEED = 500;
/** Zo ver, als deel van de breedte van het scherm, moet de kaart al gesleept zijn. */
export const COMMIT_FRACTION = 0.35;

/**
 * Of een veeg telt, gelezen op het moment dat de vinger loslaat: waar de kaart is en hoe snel hij ging.
 * Een worp in de richting van de veeg telt op elke afstand vanaf een paar pixels; een vinger die terugtrekt niet.
 */
export function swipeVerdict({ offset, velocity, width }: { offset: number; velocity: number; width: number }): Verdict {
	const side = offset > 0 ? "right" : "left";
	const distance = Math.abs(offset);
	// Bijna niets versleept is een tik of een trilling, hoe snel ook.
	if (distance < MIN_FLICK_OFFSET) return "stay";
	const fast = Math.abs(velocity) >= FLICK_SPEED;
	// Een vinger die snel terugtrekt wil de kaart houden, ook als hij al ver was.
	if (fast && Math.sign(velocity) !== Math.sign(offset)) return "stay";
	if (fast) return side;
	// Waar de kaart zou uitkomen als hij nu rustig uitrolde, zoals bij een blad.
	if (distance + Math.max(0, Math.sign(offset) * project(velocity)) * 0.3 >= width * COMMIT_FRACTION) return side;
	return "stay";
}

/** Hoe duidelijk het label bij een veeg te zien is: van 0 (nog niets) tot 1 (laat je nu los, dan gebeurt het). */
export function labelStrength(offset: number, width: number): number {
	const fraction = Math.abs(offset) / (width * COMMIT_FRACTION);
	return Math.max(0, Math.min(1, (fraction - 0.12) / 0.88));
}

/** Hoeveel graden de kaart kantelt als hij één schermbreedte is versleept. */
export const TILT = 7;

/** Hoe een kaart getekend wordt als hij `value` px is versleept: meebewegen, een beetje kantelen. Alleen `transform`. */
export const cardTransform = (value: number, width: number): string => (value === 0 ? "translate3d(0,0,0)" : `translate3d(${value}px,0,0) rotate(${(value / width) * TILT}deg)`);

export type Tally = "done" | "later" | "skipped";

/** De slotregel: wat er is gedaan, rustig, zonder wat je níet deed te tellen. */
export function finishText(counts: Record<Tally, number>): { title: string; note?: string } {
	const later = counts.later + counts.skipped;
	const parts = [counts.done > 0 ? `${counts.done} gedaan` : "", later > 0 ? `${later} voor de volgende keer` : ""].filter(Boolean);
	return {
		title: parts.length > 0 ? `Klaar. ${parts.join(", ")}` : "Klaar.",
		note: counts.skipped > 0 ? "Wat je hebt overgeslagen blijft op Voor jou staan." : undefined,
	};
}

export const itemOf = (wait: Wait): StandItem | undefined => (wait.type === "item" ? wait.item : undefined);
