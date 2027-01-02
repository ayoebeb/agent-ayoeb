import { useState } from "react";
import { ErrorNotice } from "../components/ErrorNotice";
import { Offline } from "../components/Offline";
import { Skeleton } from "../components/Skeleton";
import { describeError } from "../lib/api";
import { usageLine, useAssistant, useAssistantActions } from "../lib/assistant";
import { useNav } from "../lib/nav";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";
import { AssistentCapture } from "./AssistentCapture";

/**
 * Je assistent op één plek: aan of uit, de chat, wat hij vandaag gebruikte en wat hij
 * onthoudt. Hij bereidt voor, jij beslist; de kaarten die hij maakt staan gewoon bij
 * Voor jou. Model, map en grens stel je in op je pc.
 */
export function Assistent() {
	const nav = useNav();
	const assistant = useAssistant();
	const actions = useAssistantActions();
	const { online } = useReach();
	const [sure, setSure] = useState(false);
	const state = assistant.data;

	function guard(run: () => void) {
		if (!online) {
			showToast(NOT_REACHABLE, { tone: "error" });
			return;
		}
		run();
	}
	const failed = (failure: unknown) => showToast(describeError(failure), { tone: "error" });

	return (
		<>
			<Offline />
			{assistant.isPending ? <Skeleton /> : null}
			{assistant.isError && !state ? <ErrorNotice error={assistant.error} onRetry={() => void assistant.refetch()} retrying={assistant.isFetching} /> : null}
			{state ? (
				<>
					<div className="pwa-gr pwa-card">
						<b>{state.enabled ? "Je assistent staat aan" : "Je assistent staat uit"}</b>
						<p className="pwa-small">
							{state.enabled
								? "Hij bereidt voor en herinnert je op het juiste moment. Jij beslist."
								: "Zet hem aan voor hulp bij wat openstaat. Hij doet niets zonder jouw ja."}
						</p>
						<div className="pwa-ops">
							<button
								className="pwa-bt"
								disabled={actions.turn.isPending}
								onClick={() => guard(() => actions.turn.mutate(!state.enabled, { onError: failed }))}
								type="button"
							>
								{state.enabled ? "Zet uit" : "Zet aan"}
							</button>
							{state.enabled && state.sessionId ? (
								<button className="pwa-bt" onClick={() => nav.openChat(state.sessionId!, "Assistent")} type="button">
									Open de chat
								</button>
							) : null}
						</div>
					</div>

					{state.enabled ? <AssistentCapture /> : null}

					{state.enabled ? (
						<>
							<p className="pwa-list-pad">{usageLine(state)}</p>
							{state.use.nearLimit ? <p className="pwa-list-pad pwa-small">Je abonnement zit bijna aan de grens. Alleen wat dringend is gaat door.</p> : null}
						</>
					) : null}

					<h2 className="pwa-h2">Dit onthoudt hij</h2>
					{state.notes.length === 0 ? <p className="pwa-list-pad pwa-small">Nog niets onthouden.</p> : null}
					{state.notes.length > 0 ? (
						<div className="pwa-gr">
							{state.notes.map((note) => (
								<div className="pwa-li" data-plain key={note.id}>
									<span className="pwa-li-x">{note.text}</span>
									<button
										aria-label={`Vergeet: ${note.text}`}
										className="pwa-bt"
										disabled={actions.forget.isPending}
										onClick={() => guard(() => actions.forget.mutate(note.id, { onError: failed }))}
										type="button"
									>
										Vergeet
									</button>
								</div>
							))}
						</div>
					) : null}
					{state.notes.length > 1 ? (
						<div className="pwa-ops">
							<button
								className="pwa-bt"
								disabled={actions.forgetAll.isPending}
								onClick={() =>
									guard(() => {
										if (!sure) return setSure(true);
										setSure(false);
										actions.forgetAll.mutate(undefined, { onError: failed });
									})
								}
								type="button"
							>
								{sure ? "Ja, vergeet alles" : "Vergeet alles"}
							</button>
						</div>
					) : null}
					<p className="pwa-list-pad pwa-small">Model, map met notities en de grens per dag stel je in op je pc.</p>
				</>
			) : null}
		</>
	);
}

