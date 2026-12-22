export type Tab = "stand" | "chats" | "workers";

const TABS: { id: Tab; label: string }[] = [
	{ id: "stand", label: "Stand" },
	{ id: "chats", label: "Chats" },
	{ id: "workers", label: "Workers" },
];

/** The three bottom tabs. Each target is at least 44px tall. */
export function TabBar({ active, onSelect, standBadge = 0 }: { active: Tab; onSelect: (tab: Tab) => void; standBadge?: number }) {
	return (
		<nav aria-label="Main" className="pwa-tabbar">
			{TABS.map((tab) => (
				<button aria-current={active === tab.id ? "page" : undefined} className="pwa-tab" key={tab.id} onClick={() => onSelect(tab.id)} type="button">
					<span>{tab.label}</span>
					{tab.id === "stand" && standBadge > 0 ? <span aria-label={`${standBadge} waiting`} className="pwa-badge">{standBadge}</span> : null}
				</button>
			))}
		</nav>
	);
}
