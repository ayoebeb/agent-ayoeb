import { ChatView } from "../components/ChatView";
import { ErrorNotice } from "../components/ErrorNotice";
import { Leeg } from "../components/Leeg";
import { Skeleton } from "../components/Skeleton";
import { describeError } from "../lib/api";
import { useAssistant, useAssistantActions } from "../lib/assistant";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";

/** Drie voorbeelden in gewone woorden. Een tik zet de tekst in het invoervak (verstuurd wordt er pas als jij dat doet), of opent de fotokiezer. */
export const EXAMPLES: readonly { label: string; text?: string }[] = [{ label: "Wat staat er open?", text: "Wat staat er open?" }, { label: "Onthoud dat", text: "Onthoud dat " }, { label: "Maak een foto van een bon" }];

/**
 * Het tabblad Assistent is het gesprek met je assistent: de chat met zijn invoervak (typen, dicteren met de microfoon van je
 * toetsenbord, foto's). Aan of uit, wat hij onthoudt en wat hij vandaag gebruikte staan achter de knop rechtsboven (AssistentSheet).
 * Hij bereidt voor, jij beslist; de kaarten die hij maakt staan bij Voor jou.
 */
export function Assistent() {
	const assistant = useAssistant();
	const actions = useAssistantActions();
	const { online } = useReach();
	const state = assistant.data;

	function turnOn() {
		if (!online) {
			showToast(NOT_REACHABLE, { tone: "error" });
			return;
		}
		actions.turn.mutate(true, { onError: (failure) => showToast(describeError(failure), { tone: "error" }) });
	}

	if (assistant.isPending) return <Skeleton />;
	if (!state) return <ErrorNotice error={assistant.error} onRetry={() => void assistant.refetch()} retrying={assistant.isFetching} />;

	if (!state.enabled) {
		return (
			<div className="pwa-aoff">
				<Leeg title="Je assistent staat uit">Zet hem aan en hij helpt je met wat openstaat.</Leeg>
				<ul className="pwa-aoff-l">
					<li>Hij houdt bij wat openstaat en bereidt dingen voor.</li>
					<li>Hij onthoudt wat jij hem vertelt. Jij leest en wist dat altijd zelf.</li>
					<li>Hij betaalt, mailt of wist nooit iets zonder jouw ja.</li>
				</ul>
				<button className="pwa-bt" data-p disabled={actions.turn.isPending} onClick={turnOn} type="button">
					Zet aan
				</button>
			</div>
		);
	}

	if (!state.sessionId) return <p className="pwa-note">Je assistent start op…</p>;

	return (
		<ChatView
			assistant
			empty={({ fill, pickPhoto }) => (
				<div className="pwa-ex">
					<p>Vraag iets, of vertel wat hij moet onthouden. Probeer bijvoorbeeld:</p>
					<div aria-label="Voorbeelden" className="pwa-chips" role="group">
						{EXAMPLES.map((example) => (
							<button className="pwa-chip" key={example.label} onClick={() => (example.text === undefined ? pickPhoto() : fill(example.text))} type="button">
								{example.label}
							</button>
						))}
					</div>
				</div>
			)}
			sessionId={state.sessionId}
			top={state.use.nearLimit ? <p className="pwa-note">Je abonnement zit bijna aan de grens. Alleen wat dringend is gaat door.</p> : undefined}
		/>
	);
}
