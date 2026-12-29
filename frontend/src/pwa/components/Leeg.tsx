import type { ReactNode } from "react";

/** Een lege staat: het Ayo-icoon, wat er aan de hand is en wat je verder kunt verwachten. */
export function Leeg({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="pwa-leeg">
			<img alt="" height="92" src="icons/icon-192.png" width="92" />
			<h2>{title}</h2>
			<p>{children}</p>
		</div>
	);
}
