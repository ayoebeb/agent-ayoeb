import { useState, type FormEvent } from "react";
import { createApi, describeError } from "../lib/api";

/** Asks for the Connect Mobile password once; a correct one is kept on the phone. */
export function LoginScreen({ onSignedIn, notice }: { onSignedIn: (password: string) => void; notice?: string }) {
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	async function submit(event: FormEvent) {
		event.preventDefault();
		const typed = password.trim();
		if (!typed) return;
		setBusy(true);
		setError(undefined);
		try {
			// Any call that needs the password proves it before it is kept.
			await createApi(typed).get("/api/v1/orchestrators");
			onSignedIn(typed);
		} catch (failure) {
			setError(describeError(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<main className="pwa-login">
			<h1>Ayo</h1>
			<p className="pwa-login-lead">Enter the connection password from Connect Mobile on your PC. You only do this once on this phone.</p>
			{notice ? <p className="pwa-note" role="status">{notice}</p> : null}
			<form onSubmit={(event) => void submit(event)}>
				<label htmlFor="pwa-password">Connection password</label>
				<input
					autoCapitalize="off"
					autoComplete="current-password"
					autoCorrect="off"
					disabled={busy}
					id="pwa-password"
					onChange={(event) => setPassword(event.target.value)}
					spellCheck={false}
					type="password"
					value={password}
				/>
				{error ? <p className="pwa-error" role="alert">{error}</p> : null}
				<button className="pwa-button pwa-button-primary pwa-button-big" disabled={busy || !password.trim()} type="submit">
					{busy ? "Checking…" : "Connect"}
				</button>
			</form>
			<p className="pwa-hint">Your password stays on this phone.</p>
		</main>
	);
}
