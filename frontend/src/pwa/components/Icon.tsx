/** One stroke style for every icon of the phone app: drawn here, so nothing loads and nothing is an emoji. */
const PATHS = {
	stand: <><path d="M9.5 6h11M9.5 12h11M9.5 18h11" /><path d="M3.5 6.2l1.3 1.3L7 5M3.5 12.2l1.3 1.3L7 11M3.5 18.2l1.3 1.3L7 17" /></>,
	chats: <path d="M5 4.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 3.5v-3.5H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z" />,
	workers: <><path d="M12 3l9 5-9 5-9-5 9-5z" /><path d="M3 12.5l9 5 9-5" /><path d="M3 17l9 5 9-5" /></>,
	back: <path d="M15 5l-7 7 7 7" />,
	go: <path d="M9 5l7 7-7 7" />,
	down: <path d="M6 9l6 6 6-6" />,
	plus: <path d="M12 5v14M5 12h14" />,
	up: <path d="M12 19V6M6 12l6-6 6 6" />,
	close: <path d="M6 6l12 12M18 6L6 18" />,
	photo: <><rect height="15" rx="3" width="18" x="3" y="4.5" /><circle cx="9" cy="10" r="1.6" /><path d="M4 18l5-5 4 4 3-3 4 4" /></>,
	ext: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" /></>,
	check: <path d="M5 12.5l4.5 4.5L19 7" />,
	share: <><path d="M12 15V4M8 8l4-4 4 4" /><path d="M5 12v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></>,
	offline: <><rect height="12" rx="2" width="18" x="3" y="4" /><path d="M9 20h6M12 16v4M4 3l16 18" /></>,
	done: <><circle cx="12" cy="12" r="9" /><path d="M8 12.5l3 3 5-6" /></>,
	bolt: <path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z" />,
	stop: <rect height="12" rx="2.5" width="12" x="6" y="6" />,
	play: <path d="M8 5l11 7-11 7V5z" />,
	file: <><path d="M7 3h7l5 5v13H7z" /><path d="M14 3v5h5" /></>,
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 24, filled = false }: { name: IconName; size?: number; filled?: boolean }) {
	return (
		<svg aria-hidden="true" className={filled ? "pwa-icon pwa-icon-fill" : "pwa-icon"} height={size} viewBox="0 0 24 24" width={size}>
			{PATHS[name]}
		</svg>
	);
}

/** The working spinner of a run or a worker. It stands still under reduced motion. */
export function Spinner() {
	return (
		<svg aria-hidden="true" className="pwa-spin" height="22" viewBox="0 0 24 24" width="22">
			<circle cx="12" cy="12" r="9" />
			<path d="M12 3a9 9 0 0 1 9 9" />
		</svg>
	);
}
