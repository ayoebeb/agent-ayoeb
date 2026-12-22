import { Check, Copy } from "@/components/app-icons";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PhoneAppAddress } from "../../lib/phone-app-address";
import { Button } from "../ui/button";

/**
 * Part of Connect Mobile: the addresses of the phone web app the daemon serves
 * (the first one is the code beside it), the password slot passed as children,
 * and the three steps that put it on an iPhone's Home Screen.
 */
export function ConnectMobileWebApp({ addresses, children }: { addresses: readonly PhoneAppAddress[]; children?: ReactNode }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState<string>();
	if (addresses.length === 0) return null;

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
		<section aria-label={t("mobile.webApp.title")} className="mt-4 flex flex-col gap-2" data-testid="mobile-web-app">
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
			{children}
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
