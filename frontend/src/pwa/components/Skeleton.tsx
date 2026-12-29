/** De pagina houdt zijn vorm terwijl het eerste antwoord onderweg is. */
export function Skeleton() {
	return (
		<div aria-busy="true" aria-label="Laden" className="pwa-skel" role="status">
			<span />
			<span />
			<span />
		</div>
	);
}
