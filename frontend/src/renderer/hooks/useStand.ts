import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { LOCAL_HOST, type HostId } from "../lib/hosts";
import { fetchStand, sortStandItems, standQueryKey, type StandData } from "../lib/stand";
import { useConnectedHosts } from "./useHostConnection";

/** One project of one computer, or every project of this and the linked computers. */
export type StandScope = { kind: "all" } | { kind: "project"; hostId: HostId; projectId: string };

const LOCAL_POLL_MS = 10_000;
// Another computer is asked less often: its own desktop shows changes at once.
const HOST_POLL_MS = 30_000;

export type Stand = StandData & {
	/** Nothing has answered yet. */
	isPending: boolean;
	/** This computer's Stand (or the asked one) could not be read. */
	isError: boolean;
};

/**
 * The Stand items of the scope. A linked computer that is not connected is not
 * asked; one whose read fails shows nothing, so a question of a computer that
 * went away is not offered as current.
 */
export function useStand(scope: StandScope, enabled = true): Stand {
	const connected = useConnectedHosts();
	const projectHost = scope.kind === "project" ? scope.hostId : undefined;
	const projectId = scope.kind === "project" ? scope.projectId : undefined;
	const hosts = useMemo<HostId[]>(() => {
		if (projectHost === undefined) return [LOCAL_HOST, ...connected];
		return projectHost === LOCAL_HOST || connected.includes(projectHost) ? [projectHost] : [];
	}, [connected, projectHost]);
	const queries = useQueries({
		queries: hosts.map((hostId) => ({
			queryKey: standQueryKey(hostId, projectId),
			queryFn: () => fetchStand(hostId, projectId),
			enabled,
			retry: 1,
			refetchInterval: hostId === LOCAL_HOST ? LOCAL_POLL_MS : HOST_POLL_MS,
		})),
	});
	// The first host is this computer, or the one asked for. Its last answer is
	// kept through a failed poll; another computer's is dropped.
	const data = queries.flatMap((query, index) => (query.data && (index === 0 || !query.isError) ? [query.data] : []));
	return {
		items: sortStandItems(data.flatMap((entry) => entry.items)),
		auto: data.flatMap((entry) => entry.auto),
		isPending: queries.some((query, index) => index === 0 && query.isPending),
		isError: Boolean(queries[0]?.isError),
	};
}

/**
 * How many items wait on the user beyond the workers, which the crew counts
 * itself: the unanswered items and the other derived ones.
 */
export function useStandWaiting(scope: StandScope, enabled = true): number {
	const { items, auto } = useStand(scope, enabled);
	return (
		items.filter((item) => item.group === "you" && !item.answeredAt).length +
		auto.filter((item) => item.group === "you" && item.kind !== "worker").length
	);
}
