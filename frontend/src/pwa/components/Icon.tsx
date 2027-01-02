/** Eén streepstijl voor alle iconen van de app: getekend, niets wordt geladen en niets is een emoji. */
const PATHS = {
	now: <path d="M4 13h4l2 3h4l2-3h4M5.5 5h13L21 13v5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18v-5z" />,
	chats: <path d="M4 5.5h16v11H11l-5 4v-4H4z" />,
	assistant: (
		<>
			<path d="M12 3.5l1.6 4.4 4.4 1.6-4.4 1.6L12 15.5l-1.6-4.4L6 9.5l4.4-1.6z" />
			<path d="M18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
		</>
	),
	projects: <path d="M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z" />,
	more: <path d="M5.5 12h.01M12 12h.01M18.5 12h.01" strokeWidth="3.4" />,
	plus: <path d="M12 5v14M5 12h14" />,
	close: <path d="M6 6l12 12M18 6 6 18" />,
	back: <path d="m15 5-7 7 7 7" />,
	go: <path d="m9 5 7 7-7 7" />,
	down: <path d="m6 9 6 6 6-6" />,
	up: <path d="M12 19V5m-6 6 6-6 6 6" />,
	camera: (
		<>
			<path d="M4 7.5h4L9.5 5h5L16 7.5h4V19H4z" />
			<circle cx="12" cy="13" r="3.4" />
		</>
	),
	pencil: <path d="m5 19 1-4L16.5 4.5l3 3L9 18z" />,
	clock: (
		<>
			<circle cx="12" cy="12" r="8.5" />
			<path d="M12 7.5V12l3 2" />
		</>
	),
	file: <path d="M6 3.5h8l4 4v13H6zM14 3.5v4h4M9 12h6M9 16h6" />,
	search: (
		<>
			<circle cx="11" cy="11" r="6" />
			<path d="m15.5 15.5 4 4" />
		</>
	),
	bolt: <path d="M13 3 5 13.5h6L10 21l8-10.5h-6z" />,
	globe: (
		<>
			<circle cx="12" cy="12" r="8.5" />
			<path d="M3.5 12h17M12 3.5c5 5 5 12 0 17-5-5-5-12 0-17" />
		</>
	),
	check: <path d="m5 12.5 4.5 4.5L19 7" />,
	share: (
		<>
			<path d="M12 15V4M8 8l4-4 4 4" />
			<path d="M5 12v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
		</>
	),
	stop: <rect height="12" rx="2.5" width="12" x="6" y="6" />,
	copy: (
		<>
			<rect height="12" rx="2" width="12" x="8.5" y="8.5" />
			<path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5" />
		</>
	),
	user: (
		<>
			<circle cx="12" cy="8.5" r="3.5" />
			<path d="M5 20c.5-3.5 3.3-5.5 7-5.5s6.5 2 7 5.5" />
		</>
	),
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, small = false, fill = false }: { name: IconName; small?: boolean; fill?: boolean }) {
	return (
		<svg aria-hidden="true" className="pwa-icon" data-fill={fill || undefined} data-s={small || undefined} viewBox="0 0 24 24">
			{PATHS[name]}
		</svg>
	);
}

/** De werkt-nog-spinner van een agent. Hij staat stil als je minder beweging wilt. */
export function Spinner() {
	return <i aria-hidden="true" className="pwa-work" />;
}
