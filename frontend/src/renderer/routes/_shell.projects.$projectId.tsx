import { createFileRoute } from "@tanstack/react-router";
import { SessionsBoard } from "../components/SessionsBoard";
import { WhereWasIStrip } from "../components/WhereWasIStrip";

export const Route = createFileRoute("/_shell/projects/$projectId")({
	component: ProjectBoardRoute,
});

function ProjectBoardRoute() {
	const { projectId } = Route.useParams();
	return <SessionsBoard notice={<WhereWasIStrip projectId={projectId} />} projectId={projectId} />;
}
