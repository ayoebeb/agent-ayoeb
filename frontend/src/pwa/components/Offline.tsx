import { clock } from "../lib/time";
import { useReach } from "../lib/reach";

/** Zegt dat wat je ziet niet vers is: je pc of je telefoon is niet bereikbaar. Zo weet je altijd hoe oud het is. */
export function Offline() {
	const { online, phoneOnline, staleSince } = useReach();
	if (online) return null;
	const since = staleSince ? ` Dit is de laatste stand van ${clock(staleSince)}.` : "";
	return (
		<div className="pwa-off" role="status">
			<i className="pwa-dot" data-r />
			<span>{phoneOnline ? `Je pc is niet bereikbaar.${since} Ayo probeert het opnieuw.` : `Je telefoon heeft geen verbinding.${since} Ayo probeert het opnieuw.`}</span>
		</div>
	);
}
