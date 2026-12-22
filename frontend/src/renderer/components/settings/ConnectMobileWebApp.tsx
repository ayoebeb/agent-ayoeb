import { Check, Copy, QrCode } from "@/components/app-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { phoneAppAddresses } from "../../lib/phone-app-address";
import type { PairingEndpoint } from "../../lib/pairing-payload";
import { Button } from "../ui/button";
import { QrCanvas } from "./QrCanvas";

const QR_SIZE = 140;

/**
 * Part of Connect Mobile: the address of the phone web app the daemon serves,
 * and the three steps that put it on an iPhone's Home Screen. It lists the same
 * endpoints the pairing code carries, so there is no second place to set up.
 */
export function ConnectMobileWebApp({ endpoints }: { endpoints: readonly PairingEndpoint[] | undefined }) {
	const { t } = useTranslation();
	const addresses = phoneAppAddresses(endpoints);
	const [copied, setCopied] = useState<string>();
	const [showQr, setShowQr] = useState(false);
	if (addresses.length === 0) return null;
	const primary = addresses[0]!;

	const copy = async (url: string) => {
		try {
			await navigator.clipboard.writeText(url);
			setCopied(url);
			window.setTimeout(() => setCopied((current) => (current === url ? undefined : current)), 2000);
		} catch {
			// The address stays on screen to be typed.
		}
	};

	return (
		<section aria-label={t("mobile.webApp.title")} className="mt-6 flex flex-col gap-2" data-testid="mobile-web-app">
			<h3 className="text-subtitle text-settings-label">{t("mobile.webApp.title")}</h3>
			<p className="text-caption text-settings-muted">{t("mobile.webApp.hint")}</p>
			<ul className="flex flex-col gap-1">
				{addresses.map((address) => (
					<li className="flex items-center gap-2 text-control leading-6" key={address.url}>
						<span className="w-28 shrink-0 text-settings-muted">{t(`mobile.webApp.kind.${address.kind}`, { defaultValue: address.kind })}</span>
						<span className="min-w-0 flex-1 truncate font-mono text-settings-label" data-testid="mobile-web-app-address">
							{address.url}
						</span>
						<Button
							aria-label={copied === address.url ? t("mobile.webApp.copied") : t("mobile.webApp.copy")}
							onClick={() => void copy(address.url)}
							size="icon-xs"
							type="button"
							variant="quiet"
						>
							{copied === address.url ? <Check aria-hidden="true" className="size-3.5" /> : <Copy aria-hidden="true" className="size-3.5" />}
						</Button>
					</li>
				))}
			</ul>
			<div>
				<Button
					aria-expanded={showQr}
					aria-label={showQr ? t("mobile.webApp.hideQr") : t("mobile.webApp.showQr")}
					onClick={() => setShowQr((open) => !open)}
					size="icon-xs"
					type="button"
					variant="quiet"
				>
					<QrCode aria-hidden="true" className="size-3.5" />
				</Button>
				{showQr ? (
					<div className="mt-2 inline-block rounded-md bg-white p-2" data-testid="mobile-web-app-qr">
						<QrCanvas cache className="block" showLogo={false} size={QR_SIZE} value={primary.url} />
					</div>
				) : null}
			</div>
			<h4 className="mt-2 text-sm text-settings-label">{t("mobile.webApp.stepsTitle")}</h4>
			<ol className="list-decimal pl-5 text-control leading-6 text-settings-label">
				<li>{t("mobile.webApp.step1")}</li>
				<li>{t("mobile.webApp.step2")}</li>
				<li>{t("mobile.webApp.step3")}</li>
			</ol>
			{addresses.every((address) => !address.secure) ? <p className="text-caption text-settings-muted">{t("mobile.webApp.httpsNote")}</p> : null}
		</section>
	);
}
