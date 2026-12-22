import { apiErrorException } from "../../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Coffee, Copy, Globe, Info, Loader2, RotateCcw, Smartphone, TriangleAlert } from "@/components/app-icons";
import { apiClient } from "../../lib/api-client";
import { mobileStatusQueryKey } from "../../lib/mobile-status-key";
import { useStayAwake } from "../../hooks/useStayAwake";
import type { PairingEndpoint } from "../../lib/pairing-payload";
import { phoneAppAddresses } from "../../lib/phone-app-address";
import { useUiStore } from "../../stores/ui-store";
import { reasonMessage, type SetupMode } from "./ConnectMobileSetup";
import { ConnectMobileWebApp } from "./ConnectMobileWebApp";
import { QrCanvas } from "./QrCanvas";
import { InstallCloudflared } from "./InstallCloudflared";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

// The pairing panel is a fixed 240px square (size-60) so the card stays short
// and a code change can never move the layout. Codes are drawn at that size.
const QR_CODE_SIZE = 240;
// What the blurred preview shows until the real address exists. Not a real address.
const PLACEHOLDER_QR_VALUE = "https://ayo.invalid/m/";

export { mobileStatusQueryKey };

/**
 * How often to re-read mobile status, or false to stop.
 *
 * The connector takes roughly half a minute to become advertisable, and the
 * status query is otherwise fetched once on open and refetched only after a
 * mutation. Without this the modal would sit on "Preparing remote access…"
 * indefinitely while the daemon had long since finished.
 *
 * Polls only while there is a transient state to wait out, so an idle modal
 * does not keep hitting the daemon for the rest of the session.
 */
type PairingReadinessStatus = {
	enabled: boolean;
	noPublicTunnel?: boolean;
	endpoints?: readonly PairingEndpoint[];
	tunnel?: {
		supported?: boolean;
		running: boolean;
		ready: boolean;
		lastError?: string;
		[k: string]: unknown;
	};
};

function pairingIsPending(status: PairingReadinessStatus | undefined): boolean {
	if (!status?.enabled) return false;
	if (!status.endpoints || status.endpoints.length === 0) return true;
	if (status.noPublicTunnel === true) return false;
	const tunnel = status.tunnel;
	if (!tunnel || tunnel.ready || tunnel.lastError) return false;
	// A cloudflared download counts: the connector starts when it lands.
	return tunnel.supported === true || tunnel.running || tunnel.installing === true;
}

export function mobileStatusRefetchInterval(status: PairingReadinessStatus | undefined): number | false {
	return pairingIsPending(status) ? MOBILE_STATUS_POLL_MS : false;
}

const MOBILE_STATUS_POLL_MS = 2_000;

/**
 * Whether the pairing QR is safe to show.
 *
 * Pairing can start as soon as any endpoint is reachable. Remote access is
 * optional and can take up to a minute to start, so it must not block a LAN
 * code. The status query continues polling while the tunnel starts and the QR
 * is refreshed with the remote endpoint once the daemon advertises it.
 *
 * A daemon that does not report endpoints at all predates the endpoint race.
 * It has no tunnel to wait for, and its QR still works, so it is shown — the
 * absence of the field is not the same as an empty list.
 */
export function qrIsReady(status: PairingReadinessStatus): boolean {
	if (!status.enabled) return false;
	// Nothing to encode: a v2 code carries the endpoint list, and there is no
	// longer a v1 form to fall back to. An absent list is as unready as an empty
	// one — it means the daemon has not told us where it can be reached.
	if (!status.endpoints || status.endpoints.length === 0) return false;
	return true;
}

/**
 * "failed" when the code on screen has no public tunnel because remote access
 * could not start, or null. Without the tunnel the code reaches this machine
 * from elsewhere only over Tailscale, if it carries a tailnet address, and a
 * LAN-only code looks identical to a complete one, so the panel says so.
 * While the tunnel is still starting nothing is said: the code refreshes by
 * itself once it is up. cloudflared being absent is stated separately
 * (remoteAccessUnavailable), and opting out of the tunnel is the user's own
 * choice, so neither is reported.
 */
export function localOnlyReason(status: PairingReadinessStatus): "failed" | null {
	if (!status.enabled || !status.endpoints || status.endpoints.length === 0) return null;
	if (status.endpoints.some((e) => e.kind === "tunnel")) return null;
	if (status.noPublicTunnel === true || status.tunnel?.supported === false) return null;
	if (status.tunnel?.lastError) return "failed";
	return null;
}

/** The Settings opening the sidebar's auto-start last ran for. Settings makes a
 * new object for every opening; kept outside the component, it survives the
 * Mobile page unmounting when the user visits another page and comes back. */
let pairingHandledFor: unknown = null;

interface MobileStatus {
	enabled: boolean;
	/** An AO account holds this machine's account token, listed or not. */
	accountLinked?: boolean;
	/** User intent, independent of whether cloudflared is installed or running. */
	noPublicTunnel?: boolean;
	/** This machine's stable identity, echoed into the pairing code so the phone
	 * can verify the endpoints it races. Optional: a daemon predating the
	 * endpoint race does not send it, and the QR falls back to the v1 payload. */
	hostId?: string;
	/** Every advertised way to reach this daemon, in preference order. Optional
	 * for the same reason as hostId. */
	endpoints?: PairingEndpoint[];
	/** Managed remote-access connector state, for showing progress while the
	 * tunnel comes up. */
	tunnel?: {
		/** False when this machine has no connector at all — cloudflared is
		 * absent. Distinct from "not started yet", which is running:false. */
		supported?: boolean;
		/** Set while no connector is installed but one is being installed. */
		installing?: boolean;
		running: boolean;
		ready: boolean;
		hostname: string;
		location: string;
		lastError: string;
		/** Set while the connector serves the computer's fixed address. */
		fixed?: boolean;
	};
	host: string;
	tailscaleHost: string;
	port: number;
	password: string;
	warning: string;
	securePairing: {
		enabled: boolean;
		available: boolean;
		active: boolean;
		host: string;
		port: number;
		reason: string;
	};
	/** macOS-only option to hold the machine awake while the bridge is on.
	 * Optional: a daemon predating it does not send the block. */
	keepAwake?: {
		supported: boolean;
		enabled: boolean;
		active: boolean;
		hasBattery: boolean;
		lidClosed?: boolean;
		lidSupported?: boolean;
		lidActive?: boolean;
		lidReason?: string;
	};
}

export async function fetchMobileStatus(): Promise<MobileStatus> {
	const { data, error } = await apiClient.GET("/api/v1/mobile/status");
	if (error || !data) throw apiErrorException(error);
	return data;
}

const TUNNEL_POLL_MS = 2_000;
// A tunnel usually has its address within half a minute.
const TUNNEL_WAIT_MS = 90_000;

/** The tunnel address in the form the daemon's address publisher sends, so a
 * later publish never rewrites the record and reconnects every device. */
export function tunnelUrl(status: MobileStatus): string | null {
	const tunnel = status.endpoints?.find((endpoint) => endpoint.kind === "tunnel" && endpoint.secure);
	return tunnel ? `https://${tunnel.host}:${tunnel.port}` : null;
}

/** Polls until the tunnel has a public address; null when no connector is installed or on its way. */
export async function waitForTunnel(timeoutMessage: string): Promise<{ status: MobileStatus; url: string } | null> {
	let deadline = Date.now() + TUNNEL_WAIT_MS;
	for (;;) {
		const status = await fetchMobileStatus();
		const url = tunnelUrl(status);
		if (url) return { status, url };
		if (status.tunnel?.supported === false) {
			// No connector, and none on its way; one that is starts the tunnel by itself when it lands.
			if (!status.tunnel.installing) return null;
			// The download, tens of MB on a slow link, does not count against the tunnel's start.
			deadline = Date.now() + TUNNEL_WAIT_MS;
		}
		if (status.tunnel?.lastError) throw new Error(status.tunnel.lastError);
		if (Date.now() >= deadline) throw new Error(timeoutMessage);
		await new Promise((resolve) => setTimeout(resolve, TUNNEL_POLL_MS));
	}
}

type KeepAwakeStatus = NonNullable<MobileStatus["keepAwake"]>;

/**
 * Keep awake as last seen, for the one moment nothing better is known: a cold
 * open of this page before the status has loaded (Settings prefetches it, so
 * this is rare). The row is drawn disabled in this state rather than popping
 * in, or flipping, when the status lands.
 */
/**
 * Gives this computer a new connection password, which locks out every
 * device that holds the old one. Connect Mobile's Regenerate and the prompt
 * after removing a remote host both use it.
 */
export async function rotatePairingPassword(options: { onRotated?: () => void } = {}): Promise<MobileStatus | undefined> {
	const { data, error } = await apiClient.POST("/api/v1/mobile/regenerate");
	if (error) throw apiErrorException(error);
	options.onRotated?.();
	return data;
}

const KEEP_AWAKE_STORAGE_KEY = "ao.mobile.keepAwake";

function readLastKeepAwake(): KeepAwakeStatus | null {
	try {
		const raw = window.localStorage?.getItem(KEEP_AWAKE_STORAGE_KEY);
		if (!raw) return null;
		const saved = JSON.parse(raw) as Partial<KeepAwakeStatus> | null;
		if (typeof saved?.supported !== "boolean" || typeof saved.enabled !== "boolean") return null;
		return { supported: saved.supported, enabled: saved.enabled, active: false, hasBattery: saved.hasBattery === true, lidClosed: saved.lidClosed === true, lidSupported: saved.lidSupported === true };
	} catch {
		return null;
	}
}

function rememberKeepAwake(keepAwake: KeepAwakeStatus | undefined) {
	try {
		if (!keepAwake) window.localStorage?.removeItem(KEEP_AWAKE_STORAGE_KEY);
		else
			window.localStorage?.setItem(
				KEEP_AWAKE_STORAGE_KEY,
				JSON.stringify({ supported: keepAwake.supported, enabled: keepAwake.enabled, hasBattery: keepAwake.hasBattery, lidClosed: keepAwake.lidClosed, lidSupported: keepAwake.lidSupported }),
			);
	} catch {
		// Storage can be unavailable; the row then waits for the status.
	}
}

export function ConnectMobileContent({ active }: { active: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [copied, setCopied] = useState(false);
	const [optimisticEnabled, setOptimisticEnabled] = useState<boolean | null>(null);
	const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Pinned to "lan" while the connection picker below is commented out.
	// setMode is still called by the close-reset effect.
	const [mode, setMode] = useState<SetupMode>("lan");
	/*
	const modeOptions = [
		{ value: "lan", label: t("mobile.lan") },
		{ value: "tailscale", label: t("mobile.tailscale") },
	] satisfies SettingsOption<SetupMode>[];
	*/

	useEffect(() => {
		return () => {
			if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
		};
	}, []);

	// Opened from the sidebar's Connect mobile, the user asked to pair a phone.
	const settingsModal = useUiStore((state) => state.settingsModal);
	const startPairing = settingsModal?.scope === "global" && settingsModal.startPairing === true;

	const query = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		enabled: active,
		// The auto-start below acts only on a fresh read.
		refetchOnMount: startPairing ? "always" : true,
		// Keep refreshing through every enabled-but-not-advertisable startup
		// state — see mobileStatusRefetchInterval.
		refetchInterval: (q) => mobileStatusRefetchInterval(q.state.data),
	});

	const reportedOpen = useRef(false);
	const initialEnabled = query.data?.enabled;
	useEffect(() => {
		if (!active) {
			reportedOpen.current = false;
			setMode("lan");
			setOptimisticEnabled(null);
			return;
		}
		if (initialEnabled === undefined || reportedOpen.current) return;
		reportedOpen.current = true;
	}, [active, initialEnabled]);

	const keepAwakeStatus = query.data?.keepAwake;
	const hasStatus = query.data !== undefined;
	useEffect(() => {
		if (hasStatus) rememberKeepAwake(keepAwakeStatus);
	}, [hasStatus, keepAwakeStatus]);

	const invalidate = () => {
		void queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey });
	};

	const serverEnabled = query.data?.enabled;
	useEffect(() => {
		if (optimisticEnabled !== null && serverEnabled === optimisticEnabled) {
			setOptimisticEnabled(null);
		}
	}, [optimisticEnabled, serverEnabled]);

	const enable = useMutation({
		mutationFn: async () => {
			const { data, error } = await apiClient.POST("/api/v1/mobile/enable");
			if (error) throw apiErrorException(error);
			return data;
		},
		// The first call can turn the bridge on before the second fails, so read back what is actually on.
		onSettled: invalidate,
		onError: () => setOptimisticEnabled(null),
	});

	// After cloudflared is installed: starts the tunnel on a bridge that began LAN-only.
	const startRemoteAccess = useMutation({
		mutationFn: async () => {
			const { data, error } = await apiClient.POST("/api/v1/mobile/remote-access");
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: invalidate,
	});

	const regenerate = useMutation({
		// The new password shows at once.
		mutationFn: () => rotatePairingPassword({ onRotated: invalidate }),
		onSuccess: invalidate,
	});

	const disable = useMutation({
		mutationFn: async () => {
			const { error } = await apiClient.POST("/api/v1/mobile/disable");
			if (error) throw apiErrorException(error);
		},
		// Shutdown can finish before returning an error. Refresh the actual
		// server state while retaining the mutation error for the user.
		onSettled: invalidate,
		onError: () => setOptimisticEnabled(null),
	});

	const setSecure = useMutation({
		mutationFn: async (secureEnabled: boolean) => {
			const { data, error } = await apiClient.POST("/api/v1/mobile/secure-pairing", { body: { enabled: secureEnabled } });
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: invalidate,
	});

	// Share wake ownership with the sidebar; mobile also opts into lid-closed wake.
	const stayAwake = useStayAwake(active);


	// TLS turns itself on wherever Tailscale exists — it is not a switch, and it
	// is deliberately not tied to the connection picker. iOS refuses cleartext
	// to a 100.x address, so a Tailscale pairing without it works on Android and
	// fails on iPhone with nothing on either side to say why. Keying this to a
	// UI mode would mean hiding that picker also silently disables TLS, which is
	// the opposite of what a hidden control should do.
	//
	// secureAttempted keeps it to one attempt per panel session: a tailnet with
	// no certificates fails every time, and retrying on each status poll would
	// hammer the daemon. secureReasonText surfaces the failure; reopening the
	// panel is the retry.
	const secureAttempted = useRef(false);
	useEffect(() => {
		if (!active) {
			secureAttempted.current = false;
			return;
		}
		// No tailnet address on this machine means nothing for TLS to serve.
		if (!query.data?.tailscaleHost) return;
		const secure = query.data?.securePairing;
		if (!secure || secure.enabled || !secure.available) return;
		if (secureAttempted.current || setSecure.isPending) return;
		secureAttempted.current = true;
		setSecure.mutate(true);
	}, [active, query.data?.tailscaleHost, query.data?.securePairing, setSecure]);

	const status = query.data;
	const enabled = optimisticEnabled ?? status?.enabled ?? false;
	const secureActive = mode === "tailscale" && (status?.securePairing?.active ?? false);
	// Tunnel-only hosts deliberately have no LAN address. Use the same daemon
	// endpoint list for both the offer and the address shown beside it.
	const activeEndpoint = status?.endpoints?.[0];
	const noEndpointAvailable =
		!activeEndpoint &&
		(status?.noPublicTunnel === true || status?.tunnel?.supported === false || Boolean(status?.tunnel?.lastError));
	// No connector on this machine at all: cloudflared is absent and nothing
	// installs it. Pairing still works on the local network, so this is a
	// caveat to state rather than a failure to block on.
	const remoteAccessUnavailable = status?.tunnel ? status.tunnel.supported === false : false;
	const localOnly = status ? localOnlyReason({ ...status, enabled }) : null;
	const viaTailscale = status?.endpoints?.some((e) => e.kind === "tailscale") ?? false;
	const secureBlocked = mode === "tailscale" && (status?.securePairing?.enabled ?? false) && !secureActive;

	const busy =
		enable.isPending ||
		startRemoteAccess.isPending ||
		regenerate.isPending ||
		disable.isPending ||
		setSecure.isPending ||
		stayAwake.busy;

	const clearActionErrors = () => {
		enable.reset();
		startRemoteAccess.reset();
		regenerate.reset();
		disable.reset();
		setSecure.reset();
	};

	const copyPassword = async () => {
		if (!status?.password) return;
		try {
			await navigator.clipboard.writeText(status.password);
			setCopied(true);
			if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
			copiedTimeoutRef.current = setTimeout(() => setCopied(false), 1500);
		} catch {
			// Clipboard can reject (permissions / non-secure context).
		}
	};

	const turnOn = () => {
		if (busy || enabled) return;
		clearActionErrors();
		setOptimisticEnabled(true);
		enable.mutate();
	};
	const startBridge = () => turnOn();

	// From the sidebar, Connect Mobile turns on without a second click, once
	// per opening, and only if a fresh read says it is off: every enable makes
	// a new password, so a cached "off" for a running bridge would disconnect
	// its phones. Not a toggle the user made, so not reported as one. Browsing
	// to this page from Settings turns nothing on.
	useEffect(() => {
		if (!startPairing || pairingHandledFor === settingsModal) return;
		if (!active || !query.isFetchedAfterMount || query.isFetching || query.isError || busy) return;
		pairingHandledFor = settingsModal;
		if (query.data?.enabled === false) turnOn();
	});

	const actionError =
		(enable.error instanceof Error && enable.error.message) ||
		(startRemoteAccess.error instanceof Error && startRemoteAccess.error.message) ||
		(regenerate.error instanceof Error && regenerate.error.message) ||
		(disable.error instanceof Error && disable.error.message) ||
		(setSecure.error instanceof Error && setSecure.error.message) ||
		stayAwake.error ||
		null;

	const turnOff = () => {
		clearActionErrors();
		setOptimisticEnabled(false);
		disable.mutate();
	};

	// Each return is one or more direct children of the settings card: the
	// pairing is a content row, keep-awake a SettingsRow, divided by the card.
	// Loading keeps the pairing layout, and Keep awake in its last-known state,
	// so the card does not jump from one short row to the full block when the
	// status lands. Settings prefetches the status, so this is a cold start only.
	if (query.isLoading) {
		const lastKeepAwake = readLastKeepAwake();
		return (
			<>
				<PairingLayout panel={<PairingPanel code={<QrPlaceholder value={null} />} />}>
					<WebAppHeading />
					<p className="sr-only" role="status">
						{t("mobile.checkingStatus")}
					</p>
				</PairingLayout>
				{lastKeepAwake?.supported && <KeepAwakeRow keepAwake={lastKeepAwake} disabled />}
			</>
		);
	}
	if (query.isError) {
		return (
			<p className="settings-content-row text-xs text-error">
				{query.error instanceof Error ? query.error.message : t("mobile.loadFailed")}
			</p>
		);
	}
	if (!status) return null;

	const phoneAddresses = phoneAppAddresses(status.endpoints);
	const qrUrl =
		enabled && !secureBlocked && qrIsReady({ enabled, endpoints: status.endpoints, tunnel: status.tunnel })
			? (phoneAddresses[0]?.url ?? null)
			: null;
	const secureReasonText = reasonMessage(status.securePairing?.reason ?? "", t);
	const unreachable = enabled && !qrUrl && noEndpointAvailable;
	const remoteAccessOn = qrUrl !== null && (status.endpoints?.some((e) => e.kind === "tunnel") ?? false);

	// One square: the blurred placeholder until there is an address, then the
	// phone web app's address as a code. The overlay says what is happening
	// while there is no code.
	const code = (
		<QrPlaceholder value={qrUrl}>
			{!enabled ? (
				<div className="absolute inset-0 flex items-center justify-center">
					<Button
						type="button"
						variant="primary"
						onClick={startBridge}
						disabled={busy || enabled}
					>
						{t("mobile.generate")}
					</Button>
				</div>
			) : !qrUrl && !unreachable ? (
				<div
					className="absolute inset-0 flex items-center justify-center"
					data-testid="mobile-pairing-preparing"
					role="status"
					aria-label={t("mobile.checkingStatus")}
				>
					<span className="flex h-(--size-settings-action-height) items-center rounded-(--radius-settings-action) bg-(--color-bg-secondary) px-3 text-settings-muted shadow-lg">
						<Loader2 className="size-4 animate-spin" aria-hidden="true" />
					</span>
				</div>
			) : null}
		</QrPlaceholder>
	);
	// "Remote access on" under the code once the address list carries the
	// internet address. While that address is still starting nothing is said.
	const panel = (
		<PairingPanel
			code={code}
			note={
				remoteAccessOn ? (
					<div
						className="flex flex-col items-center text-center text-xs leading-5 text-settings-muted"
						data-testid="mobile-remote-access-on"
						role="status"
					>
						<p className="flex items-center gap-1.5">
							<Globe className="size-3.5 shrink-0" aria-hidden="true" />
							{t("mobile.remoteAccessOn", "Remote access on")}
						</p>
					</div>
				) : null
			}
		/>
	);

	return (
		<>
			<PairingLayout panel={panel}>
				<WebAppHeading />

				{qrUrl && (
					<ConnectMobileWebApp addresses={phoneAddresses}>
						<dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-6 gap-y-1 text-control leading-6">
							<dt className="text-settings-muted">{t("mobile.password")}</dt>
							<dd className="flex min-w-0 items-center">
								<span className="min-w-0 truncate font-mono text-settings-label">{status.password}</span>
								<span className="ml-2 flex shrink-0 items-center">
									<Button
										type="button"
										variant="quiet"
										size="icon-xs"
										aria-label={copied ? t("mobile.passwordCopied") : t("mobile.copyPassword")}
										onClick={() => void copyPassword()}
									>
										{copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
									</Button>
									<Tooltip>
										<TooltipTrigger asChild>
											{/* Span so the tooltip still opens while the button is disabled. */}
											<span className="inline-flex">
												<Button
													type="button"
													variant="quiet"
													size="icon-xs"
													aria-label={t("mobile.regenerate")}
													disabled={busy}
													onClick={() => {
														clearActionErrors();
														regenerate.mutate();
													}}
												>
													{regenerate.isPending ? (
														<Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
													) : (
														<RotateCcw className="size-3.5" aria-hidden="true" />
													)}
												</Button>
											</span>
										</TooltipTrigger>
										<TooltipContent side="bottom">{t("mobile.regenerate")}</TooltipContent>
									</Tooltip>
								</span>
							</dd>
						</dl>
					</ConnectMobileWebApp>
				)}

				{unreachable && (
					<p className="mt-5 flex items-start gap-1.5 text-control leading-5 text-warning">
						<TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
						{mode === "tailscale" ? t("mobile.noTailscaleHost") : t("mobile.noPairingHost")}
					</p>
				)}

				{/* TLS on the tailnet: shown only when it failed. */}
				{status.tailscaleHost && secureReasonText && (
					<p data-testid="secure-pairing-reason" className="mt-4 text-control leading-5 text-warning">
						{secureReasonText}
					</p>
				)}

				{qrUrl && localOnly === "failed" && (
					// A LAN-only code looks exactly like a full one, so say what it
					// cannot reach.
					<p
						className="mt-4 flex items-start gap-1.5 text-xs leading-5 text-settings-muted"
						data-testid="mobile-local-only"
						role="status"
					>
						{/* A tailnet address does reach this machine from elsewhere, once
						    both devices are on the tailnet; only the public tunnel is missing. */}
						{viaTailscale
							? t(
									"mobile.remoteAccessFailedTailscale",
									"No public tunnel — remote access couldn't start, so away from this network the code works only over Tailscale.",
								)
							: t(
									"mobile.remoteAccessFailed",
									"Works on this network only — remote access couldn't start, so this machine can't be reached from elsewhere.",
								)}
					</p>
				)}

				{remoteAccessUnavailable && (
					// Stated rather than hidden: pairing still works on this network,
					// so this is a limitation of what the code can reach, not an
					// error. Without it the QR looks entirely normal and the user
					// discovers the gap only by being away from home.
					<div className="mt-4">
						{/* While the daemon downloads it, the row below says so instead. */}
						{!status.tunnel?.installing && (
							<p className="text-xs text-settings-muted" data-testid="mobile-remote-unavailable">
								{t(
									"mobile.remoteAccessUnavailable",
									"Works on this network only — cloudflared isn't installed, so this machine can't be reached from elsewhere.",
								)}
							</p>
						)}
						{/* Deliberately not enable(): that mints a fresh password, so
						    installing remote access would invalidate the phone the user
						    had already paired. This re-checks for the binary and starts
						    the connector, leaving the credential alone. */}
						<InstallCloudflared onInstalled={() => void startRemoteAccess.mutate()} />
					</div>
				)}
				{actionError && <p className="mt-3 text-xs text-error">{actionError}</p>}

			</PairingLayout>

			{/* The mobile connection's on and off, as one switch beside the code it makes. */}
			<SettingsRow icon={Smartphone} label={t("settings.connectMobile", "Connect mobile")} data-testid="mobile-connection">
				<Switch
					aria-label={t("settings.connectMobile", "Connect mobile")}
					disabled={busy}
					checked={enabled}
					onCheckedChange={(next) => (next ? startBridge() : turnOff())}
				/>
			</SettingsRow>

			{/* macOS wake ownership is independent of the mobile connection. */}
			{status.keepAwake?.supported && (
				<KeepAwakeRow
					keepAwake={{ ...status.keepAwake, enabled: stayAwake.on, lidClosed: stayAwake.lidOn }}
					disabled={busy || !stayAwake.supported}
					confirming={stayAwake.busy}
					onCheckedChange={(next) => {
						clearActionErrors();
						if (next) stayAwake.setLid(true);
						else stayAwake.set(false, true);
					}}
				/>
			)}
		</>
	);
}

/** One mobile wake switch includes closed-lid mode on supported Macs.
 * Remembered status stays disabled until the daemon confirms it. */
function KeepAwakeRow({
	keepAwake,
	disabled = false,
	confirming = false,
	onCheckedChange,
}: {
	keepAwake: KeepAwakeStatus;
	disabled?: boolean;
	/** A wake request is in flight; the helper may not have acknowledged it yet. */
	confirming?: boolean;
	onCheckedChange?: (next: boolean) => void;
}) {
	const { t } = useTranslation();
	const lidUnavailable = !keepAwake.lidSupported && !keepAwake.lidClosed;
	// While a request is in flight the switch already shows it, so hide the
	// transient "starting" line. Once it settles, a lease that never armed
	// stays visible: closing the lid would otherwise sleep the Mac silently.
	const lidStarting = !keepAwake.lidActive && !lidUnavailable && (!keepAwake.lidReason || keepAwake.lidReason === "starting");
	const lidNeedsAttention =
		lidUnavailable ||
		(keepAwake.enabled && keepAwake.lidClosed && !(confirming && lidStarting)) ||
		keepAwake.lidReason === "recovery_failed" ||
		keepAwake.lidReason === "lease_failed" ||
		keepAwake.lidReason === "helper_upgrade_required";
	const status = keepAwake.lidActive && keepAwake.enabled
		? t("mobile.keepAwake.lidActive", "Closed-lid keep awake is armed.")
		: keepAwake.lidReason || lidUnavailable
			? t(`mobile.keepAwake.lidReason.${keepAwake.lidReason || "unsupported"}`, "Closed-lid keep awake is unavailable. Update or restart the Ayo desktop app to retry.")
			: t("mobile.keepAwake.lidIdle", "Closed-lid wake is starting.");
	return (
		<SettingsRow
			data-testid="mobile-keep-awake"
			icon={Coffee}
			label={t("mobile.keepAwake.label")}
			description={
				<>
					{t("mobile.keepAwake.combinedHelp")}
					<Tooltip>
						<TooltipTrigger asChild>
							<Pressable
								aria-label={t("mobile.keepAwake.details")}
								className="ml-1 inline-flex align-[-0.125em] text-settings-muted hover:text-foreground"
							>
								<Info className="size-3.5" aria-hidden="true" />
							</Pressable>
						</TooltipTrigger>
						<TooltipContent className="max-w-72">
							{t("mobile.keepAwake.lidHelp")}
							{keepAwake.lidReason === "isolated_data_dir" && <p className="mt-1">{t("mobile.keepAwake.lidReason.isolated_data_dir")}</p>}
						</TooltipContent>
					</Tooltip>
					{lidNeedsAttention && keepAwake.lidReason !== "isolated_data_dir" && (
						<span className="mt-1 block" role="status">{status}</span>
					)}
				</>
			}
		>
			<Switch
				aria-label={t("mobile.keepAwake.label")}
				checked={keepAwake.enabled && keepAwake.lidClosed === true}
				disabled={disabled || lidUnavailable}
				onCheckedChange={onCheckedChange}
			/>
		</SettingsRow>
	);
}

/**
 * The pairing content row: details on the left, the code on the right.
 *
 * The code's offset from the card's top edge equals its offset from the right
 * edge (the row inset, 16px). The card already pads its block edges by
 * --space-1, so the row's own top padding is the inset minus that. Bottom
 * mirrors it: 16px to the divider above Keep awake, or to the card edge when
 * this row is the card's last child.
 */
function PairingLayout({ panel, children }: { panel: ReactNode; children: ReactNode }) {
	return (
		<div
			className="settings-content-row flex flex-col gap-6 pt-[calc(var(--settings-row-inset)-var(--space-1))] not-last:pb-(--settings-row-inset) last:pb-[calc(var(--settings-row-inset)-var(--space-1))] sm:flex-row"
			data-testid="mobile-pairing"
		>
			<div className="flex min-w-0 flex-1 flex-col">{children}</div>
			{panel}
		</div>
	);
}

/** The page's title and one line on what it is. */
function WebAppHeading() {
	const { t } = useTranslation();
	return (
		<>
			<h3 className="text-sm leading-5 text-settings-label">{t("mobile.webApp.title")}</h3>
			<p className="mt-1 text-control leading-5 text-settings-muted">{t("mobile.webApp.hint")}</p>
		</>
	);
}

/**
 * The code column: the pairing square and an optional note beneath it. Every
 * state, loading included, renders this same element with the code first, so
 * the note coming and going never changes the code's place in the tree. A
 * different wrapper would remount the code and drop PairingQr's crossfade.
 */
function PairingPanel({ code, note }: { code: ReactNode; note?: ReactNode }) {
	return (
		<div className="flex w-60 shrink-0 flex-col gap-1.5 self-start" data-testid="mobile-pairing-panel">
			{code}
			{note}
		</div>
	);
}

/**
 * The fixed 240px square every state shares: a blurred decoy code until there
 * is an address (dark on white, so a camera can scan the real one that
 * replaces it), with the state's content layered over it.
 */
function QrPlaceholder({ value, children }: { value: string | null; children?: ReactNode }) {
	return (
		<div className="relative size-60 shrink-0 self-start overflow-hidden rounded-md bg-white" data-qr-value={value ?? undefined}>
			{value ? (
				<QrCanvas value={value} size={QR_CODE_SIZE} className="block" />
			) : (
				<div className="absolute inset-0 opacity-60 blur-[6px]" aria-hidden="true">
					<QrCanvas value={PLACEHOLDER_QR_VALUE} size={QR_CODE_SIZE} cache className="block" />
				</div>
			)}
			{children}
		</div>
	);
}
