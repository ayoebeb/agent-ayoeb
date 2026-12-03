import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDiskCleanup, type DiskCleanupKind, type DiskCleanupPlan, type DiskCleanupState } from "../../hooks/useDiskCleanup";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { SettingsRow } from "./SettingsRow";

const kindKeys = {
	worktree: "settings.storage.cleanup.kind.worktree",
	go_cache: "settings.storage.cleanup.kind.go_cache",
	database_events: "settings.storage.cleanup.kind.database_events",
	database_space: "settings.storage.cleanup.kind.database_space",
} as const satisfies Record<DiskCleanupKind, string>;

type Entry = {
	key: string;
	kind: DiskCleanupKind;
	path: string;
	bytes: number;
	detail?: string;
	note?: string;
};

function Entries({ title, entries, bytes }: { title: string; entries: Entry[]; bytes: (value: number) => string }) {
	const { t } = useTranslation();
	if (entries.length === 0) return null;
	return (
		<section className="flex flex-col gap-2">
			<h4 className="text-sm font-medium">{title}</h4>
			<ul className="flex flex-col gap-2">
				{entries.map((entry) => (
					<li key={entry.key} className="text-sm">
						<div className="flex items-baseline justify-between gap-3">
							<span>
								{t(kindKeys[entry.kind])}
								{entry.note ? <span className="text-muted-foreground"> · {entry.note}</span> : null}
							</span>
							{entry.bytes > 0 ? <span className="shrink-0 tabular-nums">{bytes(entry.bytes)}</span> : null}
						</div>
						<div className="break-all font-mono text-xs leading-4 text-muted-foreground">{entry.path}</div>
						{entry.detail ? <div className="text-xs leading-4 text-muted-foreground">{entry.detail}</div> : null}
					</li>
				))}
			</ul>
		</section>
	);
}

const planEntries = (plan: DiskCleanupPlan): Entry[] =>
	(plan.items ?? []).map((item) => ({
		key: `${item.kind}:${item.path}`,
		kind: item.kind,
		path: item.path,
		bytes: item.bytes,
		detail: item.reason,
	}));

/** The cleanup: a plan that removes nothing, one button to apply it, and what came of it. */
export function StorageCleanup({ bytes }: { bytes: (value: number) => string }) {
	const { t } = useTranslation();
	const cleanup = useDiskCleanup();
	// The plan whose removal is being confirmed; a newer plan closes the question.
	const [confirming, setConfirming] = useState<string | null>(null);
	const state: DiskCleanupState | undefined = cleanup.state;
	const running = state?.running ?? false;
	const plan = running ? undefined : state?.plan;
	const result = running ? undefined : state?.result;
	const items = plan ? planEntries(plan) : [];
	const failure =
		cleanup.actionError ?? (state?.error ? t("settings.storage.cleanup.failed", { error: state.error }) : null);

	let description: ReactNode = t("settings.storage.cleanup.intro");
	if (plan) {
		description =
			items.length > 0
				? t("settings.storage.cleanup.frees", { size: bytes(plan.freesBytes) })
				: t("settings.storage.cleanup.nothing");
	}
	if (result) description = t("settings.storage.cleanup.freed", { size: bytes(result.freedBytes), path: result.logPath });
	if (running) {
		description = t(
			state?.phase === "applying" ? "settings.storage.cleanup.applying" : "settings.storage.cleanup.planning",
			{ step: state?.step ?? "" },
		);
	}
	if (failure) {
		description = (
			<span role="alert" className="text-error">
				{failure}
			</span>
		);
	}

	return (
		<>
			<SettingsRow label={t("settings.storage.cleanup.label")} description={description}>
				<Button
					variant="outline"
					size="sm"
					disabled={cleanup.loading || cleanup.busy}
					onClick={running ? cleanup.cancel : cleanup.plan}
				>
					{running ? t("settings.storage.cancel") : t("settings.storage.cleanup.planButton")}
				</Button>
			</SettingsRow>
			{plan ? (
				<div className="settings-content-row flex w-full flex-col gap-4" data-testid="storage-cleanup-plan">
					<Entries title={t("settings.storage.cleanup.items")} entries={items} bytes={bytes} />
					<Entries
						title={t("settings.storage.cleanup.keptItems")}
						bytes={bytes}
						entries={(plan.kept ?? []).map((kept) => ({
							key: `${kept.kind}:${kept.path}`,
							kind: kept.kind,
							path: kept.path,
							bytes: kept.bytes,
							detail: kept.reason,
						}))}
					/>
					{items.length > 0 ? (
						<div className="flex justify-end">
							<Button variant="destructive" size="sm" disabled={cleanup.busy} onClick={() => setConfirming(plan.id)}>
								{t("settings.storage.cleanup.removeThese")}
							</Button>
						</div>
					) : null}
				</div>
			) : null}
			{result ? (
				<div className="settings-content-row w-full" data-testid="storage-cleanup-result">
					<Entries
						title={t("settings.storage.cleanup.result")}
						bytes={bytes}
						entries={(result.outcomes ?? []).map((outcome) => ({
							key: `${outcome.kind}:${outcome.path}`,
							kind: outcome.kind,
							path: outcome.path,
							bytes: outcome.bytes,
							note: outcome.removed ? t("settings.storage.cleanup.removed") : t("settings.storage.cleanup.skipped"),
							detail: outcome.skipped,
						}))}
					/>
				</div>
			) : null}
			<Dialog
				open={plan !== undefined && confirming === plan.id}
				onOpenChange={(open) => {
					if (!open) setConfirming(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("settings.storage.cleanup.confirmTitle")}</DialogTitle>
						<DialogDescription>{t("settings.storage.cleanup.confirmBody")}</DialogDescription>
					</DialogHeader>
					<div className="max-h-[50vh] overflow-y-auto">
						<Entries title={t("settings.storage.cleanup.items")} entries={items} bytes={bytes} />
					</div>
					<DialogFooter>
						<Button variant="ghost" size="sm" onClick={() => setConfirming(null)}>
							{t("settings.storage.cancel")}
						</Button>
						<Button
							variant="destructive"
							size="sm"
							disabled={cleanup.busy}
							onClick={() => {
								if (plan) cleanup.apply(plan.id);
								setConfirming(null);
							}}
						>
							{t("settings.storage.cleanup.confirm")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
