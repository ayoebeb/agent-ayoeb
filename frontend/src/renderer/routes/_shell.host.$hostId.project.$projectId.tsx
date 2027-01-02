import { createFileRoute } from "@tanstack/react-router";
import { SessionsBoard } from "../components/SessionsBoard";
import { WhereWasIStrip } from "../components/WhereWasIStrip";
import { LOCAL_HOST, refKey } from "../lib/hosts";

export const Route = createFileRoute("/_shell/host/$hostId/project/$projectId")({
	component: HostProjectBoardRoute,
});

function HostProjectBoardRoute() {
	const { hostId, projectId } = Route.useParams();
	// A linked computer keeps its own visits; the line is only for this computer's projects.
	return (
		<SessionsBoard
			key={refKey({ host: hostId, id: projectId })}
			hostId={hostId}
			notice={hostId === LOCAL_HOST ? <WhereWasIStrip projectId={projectId} /> : undefined}
			projectId={projectId}
		/>
	);
}
