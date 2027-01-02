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
	const board = <SessionsBoard key={refKey({ host: hostId, id: projectId })} hostId={hostId} projectId={projectId} />;
	if (hostId !== LOCAL_HOST) return board;
	return (
		<div className="flex h-full min-h-0 flex-col">
			<WhereWasIStrip projectId={projectId} />
			<div className="min-h-0 flex-1">{board}</div>
		</div>
	);
}
