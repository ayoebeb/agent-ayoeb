import { useState, type FormEvent } from "react";
import { createApi, describeError } from "../lib/api";

/** Vraagt één keer om het wachtwoord van "Verbinden met je telefoon" op je pc; een goed wachtwoord blijft op de telefoon. */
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
			// Elk verzoek dat het wachtwoord nodig heeft bewijst het, voordat het wordt bewaard.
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
			<p className="pwa-mu">Vul het wachtwoord in dat je ziet bij Verbinden met je telefoon op je pc. Dat hoef je op deze telefoon maar één keer te doen.</p>
			{notice ? <p role="status">{notice}</p> : null}
			<form onSubmit={(event) => void submit(event)}>
				<label htmlFor="pwa-password">Wachtwoord</label>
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
				{error ? <p className="pwa-msg-err" role="alert">{error}</p> : null}
				<button className="pwa-bt" data-p disabled={busy || !password.trim()} type="submit">
					{busy ? "Even controleren…" : "Verbinden"}
				</button>
			</form>
			<p className="pwa-small">Je wachtwoord blijft op deze telefoon.</p>
		</main>
	);
}
