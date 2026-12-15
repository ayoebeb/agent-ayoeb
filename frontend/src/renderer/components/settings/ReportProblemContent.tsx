import { useTranslation } from "react-i18next";
import { useEffect, useId, useRef, useState } from "react";
import {
	collectReportProblemDiagnostics,
	formatReportProblemDraft,
	type ReportProblemDiagnostics,
} from "../../lib/report-problem";
import { aoBridge } from "../../lib/bridge";
import { captureRendererEvent } from "../../lib/telemetry";
import { Copy } from "@/components/app-icons";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

const DEFAULT_DIAGNOSTICS: ReportProblemDiagnostics = {
	appVersion: "unknown",
	buildMode: "unknown",
	daemonState: "unknown",
	generatedAt: "unknown",
	platform: "unknown",
	routeSurface: "unknown",
};

// "Report a problem" stays on this machine: the only action copies the report
// and its safe diagnostics to the clipboard. Nothing is sent anywhere.
export function ReportProblemContent({ active }: { active: boolean }) {
	const { t } = useTranslation();
	const titleId = useId();
	const detailsId = useId();
	const titleRef = useRef<HTMLInputElement>(null);
	const [summary, setSummary] = useState("");
	const [details, setDetails] = useState("");
	const [copied, setCopied] = useState(false);
	const [copyError, setCopyError] = useState<string | null>(null);
	const [diagnostics, setDiagnostics] = useState<ReportProblemDiagnostics>(DEFAULT_DIAGNOSTICS);

	useEffect(() => {
		if (!active) {
			setSummary("");
			setDetails("");
			setCopied(false);
			setCopyError(null);
			return;
		}
		void captureRendererEvent("ao.support.opened");
		let cancelled = false;
		void collectReportProblemDiagnostics().then((nextDiagnostics) => {
			if (!cancelled) setDiagnostics(nextDiagnostics);
		});
		return () => {
			cancelled = true;
		};
	}, [active]);

	const input = { summary, details };
	const canSubmit = summary.trim().length > 0 && details.trim().length > 0;

	const clearStatus = () => {
		setCopied(false);
		setCopyError(null);
	};

	const copyDraft = async () => {
		if (!canSubmit) return;
		setCopyError(null);
		const draft = formatReportProblemDraft(input, diagnostics);
		try {
			await aoBridge.clipboard.writeText(draft);
			setCopied(true);
			setSummary("");
			setDetails("");
		} catch (err) {
			setCopyError(err instanceof Error ? err.message : t("report.copyFailed"));
			setCopied(false);
		}
	};

	return (
		<div
			className="flex flex-col gap-4"
			onKeyDown={(event) => {
				if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
					event.preventDefault();
					void copyDraft();
				}
			}}
		>
			<div className="flex flex-col gap-1.5">
				<label className="settings-field-label" htmlFor={titleId}>
					{t("report.titleLabel")}
				</label>
				<input
					ref={titleRef}
					id={titleId}
					className="settings-field-control h-control-form rounded-md!"
					value={summary}
					onChange={(event) => {
						setSummary(event.target.value);
						clearStatus();
					}}
					placeholder={t("report.titlePlaceholder")}
				/>
			</div>

			<div className="flex flex-col gap-1.5">
				<label className="settings-field-label" htmlFor={detailsId}>
					{t("report.whatHappened")}
				</label>
				<textarea
					id={detailsId}
					className="settings-field-control min-h-(--size-textarea-min) resize-none overflow-y-auto py-2.5 rounded-md!"
					value={details}
					onChange={(event) => {
						setDetails(event.target.value);
						clearStatus();
					}}
					placeholder={t("report.detailsPlaceholder")}
				/>
			</div>

			<div role="group" aria-label={t("report.copyAction")} className="flex flex-wrap items-center justify-end gap-3">
				{copyError ? (
					<p role="alert" className="text-caption leading-4 text-error">
						{copyError}
					</p>
				) : null}
				{copied && !copyError ? (
					<p className="text-caption leading-4 text-success">{t("report.copied")}</p>
				) : null}
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							type="button"
							variant="quiet"
							size="icon-sm"
							disabled={!canSubmit}
							aria-label={t("report.copyAction")}
							onClick={() => {
								void copyDraft();
							}}
						>
							<Copy className="size-icon-sm" aria-hidden="true" />
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t("report.copyAction")}</TooltipContent>
				</Tooltip>
			</div>
		</div>
	);
}
