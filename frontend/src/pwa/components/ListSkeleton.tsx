/** The shape of a list of rows while the first answer is on its way, so the page does not jump when it arrives. */
export function ListSkeleton({ rows = 4 }: { rows?: number }) {
	return (
		<div aria-busy="true" aria-label="Loading" className="pwa-skeleton pwa-skeleton-rows" role="status">
			{Array.from({ length: rows }, (_, index) => (
				<div className="pwa-sk-row" key={index}>
					<span className="pwa-sk pwa-sk-lead" />
					<span className="pwa-sk-lines">
						<span className="pwa-sk" style={{ height: 17, width: `${78 - (index % 3) * 14}%` }} />
						<span className="pwa-sk" style={{ height: 14, width: `${48 - (index % 2) * 10}%` }} />
					</span>
				</div>
			))}
		</div>
	);
}
