import { standCategory, type StandAutoItem, type StandItem } from "../../renderer/lib/stand-model";
import { isUsagePrompt, usagePromptTitle } from "./limit-prompts";

/** De plek van de kaarten van je eigen assistent: geen project, een afzender. */
export const ASSISTANT_PROJECT_ID = "__assistant__";

/** Van wie of waar een kaart komt: de naam van het project, of "Assistent" bij de kaarten van je assistent. */
export function senderName(entry: { projectId: string; projectName?: string }): string {
	if (entry.projectId === ASSISTANT_PROJECT_ID) return "Assistent";
	return entry.projectName || entry.projectId;
}

/** Wat een kaart van je vraagt, in één woord. */
export function categoryLabel(item: StandItem): string {
	if (item.group === "others") return "Wacht op iets anders";
	switch (standCategory(item)) {
		case "decide":
			return "Kiezen";
		case "test":
			return "Testen";
		case "do":
			return "Doen";
		case "later":
			return "Later";
		default:
			return "Ter info";
	}
}

export function autoLabel(auto: StandAutoItem): string {
	switch (auto.kind) {
		case "usage_prompt":
			return "Limiet bereikt";
		case "autopilot_parked":
			return "Autopilot wacht op jou";
		case "orchestrator_input":
			return "Vraag in de chat";
		default:
			return "Vraag van een agent";
	}
}

export const autoTitle = (auto: StandAutoItem): string => (isUsagePrompt(auto) ? usagePromptTitle(auto.title) : auto.title);

/** De eerste regel van een uitleg, zonder opmaaktekens: genoeg voor een rij. */
export function firstLine(detail: string): string {
	const line = detail.split("\n").find((entry) => entry.trim()) ?? "";
	return line
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_`#>]/g, "")
		.replace(/^\s*[-+]\s+/, "")
		.trim();
}
