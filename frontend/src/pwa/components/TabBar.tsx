import { Icon } from "./Icon";

export type Tab = "stand" | "chats" | "workers";

const TABS: { id: Tab; label: string }[] = [
	{ id: "stand", label: "Stand" },
	{ id: "chats", label: "Chats" },
	{ id: "workers", label: "Workers" },
];

/** The three bottom tabs: an icon over a label, each cell at least 48px tall and a third of the width. */
export function TabBar({ active, onSelect, standBadge = 0 }: { active: Tab; onSelect: (tab: Tab) => void; standBadge?: number }) {
	return (
		<nav aria-label="Main" className="pwa-tabbar">
			{TABS.map((tab) => (
				<button aria-current={active === tab.id ? "page" : undefined} className="pwa-tab" key={tab.id} onClick={() => onSelect(tab.id)} type="button">
					<span className="pwa-tab-icon">
						<Icon name={tab.id} size={26} />
						{tab.id === "stand" && standBadge > 0 ? <span aria-hidden="true" className="pwa-badge">{standBadge}</span> : null}
					</span>
					<span>{tab.label}</span>
					{/* The count is spoken after the name: "Stand, 3 waiting". (An aria-label on a plain span is ignored.) */}
					{tab.id === "stand" && standBadge > 0 ? <span className="pwa-visually-hidden">, {standBadge} waiting</span> : null}
				</button>
			))}
		</nav>
	);
}
