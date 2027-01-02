import type { Tab } from "../lib/nav";
import { Icon, type IconName } from "./Icon";

const TABS: { id: Tab; label: string; icon: IconName }[] = [
	{ id: "voorjou", label: "Voor jou", icon: "now" },
	{ id: "chats", label: "Chats", icon: "chats" },
	{ id: "assistent", label: "Assistent", icon: "assistant" },
	{ id: "projecten", label: "Projecten", icon: "projects" },
];

/** De vier tabbladen als een zwevende balk onderaan: een pictogram boven een naam, elk minstens 54 hoog. */
export function TabBar({ active, onSelect, waiting }: { active: Tab; onSelect: (tab: Tab) => void; waiting: number }) {
	return (
		<>
			<div aria-hidden="true" className="pwa-fade" />
			<nav aria-label="Hoofdmenu" className="pwa-tb">
				{TABS.map((tab) => (
					<button aria-current={active === tab.id ? "page" : undefined} key={tab.id} onClick={() => onSelect(tab.id)} type="button">
						<Icon name={tab.icon} />
						{tab.label}
						{tab.id === "voorjou" && waiting > 0 ? <em aria-label={`${waiting} wachten op jou`}>{waiting}</em> : null}
					</button>
				))}
			</nav>
		</>
	);
}
