import { describeError } from "../lib/api";

/** What went wrong, in words, with the one thing to do next: try again. */
export function ErrorNotice({ error, onRetry, retrying = false }: { error: unknown; onRetry: () => void; retrying?: boolean }) {
	return (
		<div className="pwa-error pwa-error-retry" role="alert">
			<p>{describeError(error)}</p>
			<button className="pwa-button pwa-button-secondary" disabled={retrying} onClick={onRetry} type="button">
				{retrying ? "Trying…" : "Try again"}
			</button>
		</div>
	);
}
