/**
 * The active organization's AO Cloud offering (GET /me `offering`): which
 * sandbox providers it may use, its default provider and its product kind.
 * Every B2B/B2C gate in the renderer reads this one hook.
 *
 * A control plane that predates `offering` is read through a fallback: the
 * providers come from `/me` sandboxProviders, so the app keeps working against it.
 */

import { useQuery } from "@tanstack/react-query";
import type { CloudCpMeResponse, CloudCpOrganization } from "../lib/cloud-cp/types";
import {
	CODER_PROVIDER,
	isOrgAdmin,
	cloudMeQueryKey,
	offersProviderChoice,
	resolveCloudOffering,
	type ResolvedCloudOffering,
} from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";

export interface UseCloudOfferingResult extends Omit<ResolvedCloudOffering, "source"> {
	source: ResolvedCloudOffering["source"] | undefined;
	/** The org's providers include coder: Coder project options apply. */
	hasCoder: boolean;
	/** More than one server-sent provider: a project picks where its sessions run. */
	offersProviderChoice: boolean;
	/** The signed-in user is an owner or admin of the org. */
	isOrgAdmin: boolean;
	/** Harnesses a session can start in Chat with (`/me` chatHarnesses). */
	chatHarnesses: string[];
	org: CloudCpOrganization | undefined;
	/** Mirrors useCloudCp().ready so callers can gate on one hook. */
	ready: boolean;
	/** The offering has resolved. */
	loaded: boolean;
	isLoading: boolean;
	/** `/me` failed; the offering cannot resolve until it is retried. */
	isError: boolean;
}

const EMPTY: ResolvedCloudOffering = {
	providers: [],
	defaultProvider: "",
	kind: "none",
	features: [],
	maxAttachmentBytes: undefined,
	customCoder: false,
	artifacts: false,
	coderWorkerWorkingFolder: false,
	source: "fallback",
};

// enabled=false keeps a caller that may not need the offering (a remote host's
// board) from reading this machine's settings, as useCloudCp(enabled) does.
// forOrgId resolves that organization's offering instead of the active one's
// (a session's own organization).
export function useCloudOffering(enabled = true, forOrgId?: string): UseCloudOfferingResult {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const { org } = useCloudOrg(enabled);
	const orgId = forOrgId || org?.id || "";
	const me = useQuery<CloudCpMeResponse>({
		queryKey: [...cloudMeQueryKey, baseUrl, userId],
		enabled: ready,
		// Matches useCloudOrg: entitlements can change while the app is open
		// (an org gains coder, moves to a contract), so refresh on focus.
		staleTime: 30_000,
		refetchOnWindowFocus: true,
		retry: 1,
		queryFn: ({ signal }) => client.me({ signal }),
	});
	const resolved = resolveCloudOffering(me.data, orgId || undefined) ?? EMPTY;
	const loaded = me.data !== undefined;
	return {
		...resolved,
		source: me.data ? resolved.source : undefined,
		hasCoder: resolved.providers.includes(CODER_PROVIDER),
		offersProviderChoice: me.data !== undefined && offersProviderChoice(resolved),
		isOrgAdmin: isOrgAdmin(org),
		chatHarnesses: me.data?.chatHarnesses ?? [],
		org,
		ready,
		loaded,
		isLoading: me.isLoading,
		isError: me.isError,
	};
}
