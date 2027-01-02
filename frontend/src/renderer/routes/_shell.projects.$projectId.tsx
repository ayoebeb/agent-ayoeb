import { createFileRoute } from "@tanstack/react-router";
import { SessionsBoard } from "../components/SessionsBoard";
import { WhereWasIStrip } from "../components/WhereWasIStrip";

export const Route = createFileRoute("/_shell/projects/$projectId")({
	component: ProjectBoardRoute,
});

function ProjectBoardRoute() {
	const { projectId } = Route.useParams();
	return (
		<div className="flex h-full min-h-0 flex-col">
			<WhereWasIStrip projectId={projectId} />
			<div className="min-h-0 flex-1">
				<SessionsBoard projectId={projectId} />
			</div>
		</div>
	);
}
