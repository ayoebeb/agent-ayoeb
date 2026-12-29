import { describeError } from "../lib/api";

/** Wat er misging, in woorden, met het ene wat je kunt doen: opnieuw proberen. */
export function ErrorNotice({ error, onRetry, retrying = false }: { error: unknown; onRetry: () => void; retrying?: boolean }) {
	return (
		<div className="pwa-error" role="alert">
			<p>{describeError(error)}</p>
			<button className="pwa-bt" disabled={retrying} onClick={onRetry} type="button">
				{retrying ? "Even proberen…" : "Probeer opnieuw"}
			</button>
		</div>
	);
}
