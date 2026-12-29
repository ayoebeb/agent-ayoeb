import { projectColor, projectLetter } from "../lib/projects";

/** Het blokje van een project: zijn letter op zijn eigen kleur. */
export function Mark({ id, name, small = false }: { id: string; name: string; small?: boolean }) {
	return (
		<span aria-hidden="true" className="pwa-mark" data-s={small || undefined} style={{ background: projectColor(id || name) }}>
			{projectLetter(name)}
		</span>
	);
}
