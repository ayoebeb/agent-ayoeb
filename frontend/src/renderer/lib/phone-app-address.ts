import type { PairingEndpoint } from "./pairing-payload";

/** Where the phone web app (served by the daemon at /m/) can be opened. */
export type PhoneAppAddress = { kind: string; url: string; secure: boolean };

const KIND_ORDER = ["tailscale", "tunnel", "lan", "relay"];

/**
 * One address per endpoint the daemon advertises, HTTPS ones first: an iPhone
 * runs a Home Screen app best over HTTPS. The path is relative to the page, so
 * the same app works at each of them.
 */
export function phoneAppAddresses(endpoints: readonly PairingEndpoint[] | undefined): PhoneAppAddress[] {
	return [...(endpoints ?? [])]
		.filter((endpoint) => endpoint.host !== "" && endpoint.port > 0)
		// The plain tailnet address is the same machine as its HTTPS one; list one.
		.filter((endpoint, _i, all) => endpoint.secure || endpoint.kind !== "tailscale" || !all.some((other) => other.kind === "tailscale" && other.secure))
		.map((endpoint) => {
			const host = endpoint.host.includes(":") && !endpoint.host.startsWith("[") ? `[${endpoint.host}]` : endpoint.host;
			const defaultPort = endpoint.secure ? 443 : 80;
			const authority = endpoint.port === defaultPort ? host : `${host}:${endpoint.port}`;
			return { kind: endpoint.kind, secure: endpoint.secure, url: `${endpoint.secure ? "https" : "http"}://${authority}/m/` };
		})
		.sort((a, b) => Number(b.secure) - Number(a.secure) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}
