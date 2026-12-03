import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDiskReport, type DiskReport, type DiskReportWorktree } from "../../hooks/useDiskReport";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { StorageCleanup } from "./StorageCleanup";
import { StorageLimitRows } from "./StorageLimitRows";

const ruleKeys = {
	missing: "settings.storage.rule.missing",
	orchestrator: "settings.storage.rule.orchestrator",
	live_agent: "settings.storage.rule.live_agent",
	reviewer: "settings.storage.rule.reviewer",
	terminal: "settings.storage.rule.terminal",
	process: "settings.storage.rule.process",
	session_open: "settings.storage.rule.session_open",
	owner_open: "settings.storage.rule.owner_open",
	locked: "settings.storage.rule.locked",
	not_a_worktree: "settings.storage.rule.not_a_worktree",
	git_unknown: "settings.storage.rule.git_unknown",
	changed: "settings.storage.rule.changed",
	untracked: "settings.storage.rule.untracked",
	detached: "settings.storage.rule.detached",
	remote_unknown: "settings.storage.rule.remote_unknown",
	unpushed: "settings.storage.rule.unpushed",
	local_files: "settings.storage.rule.local_files",
	pr_not_merged: "settings.storage.rule.pr_not_merged",
	no_pr: "settings.storage.rule.no_pr",
	pr_unknown: "settings.storage.rule.pr_unknown",
	not_in_merged_pr: "settings.storage.rule.not_in_merged_pr",
	unreadable: "settings.storage.rule.unreadable",
	facts_unknown: "settings.storage.rule.facts_unknown",
	package_files: "settings.storage.rule.package_files",
} as const satisfies Record<NonNullable<DiskReportWorktree["rule"]>, string>;

const verdictKeys = {
	yes: "settings.storage.verdict.yes",
	no: "settings.storage.verdict.no",
	unknown: "settings.storage.verdict.unknown",
} as const satisfies Record<DiskReportWorktree["verdict"], string>;

// Colour only marks what stands out; the word always says it too.
const verdictTone = { yes: "text-success", no: "text-foreground", unknown: "text-status-in-review" } as const;

const stateKeys = {
	active: "settings.storage.state.active",
	idle: "settings.storage.state.idle",
	waiting_input: "settings.storage.state.waiting_input",
	blocked: "settings.storage.state.blocked",
	exited: "settings.storage.state.exited",
	hibernated: "settings.storage.state.hibernated",
	terminated: "settings.storage.state.terminated",
} as const;

const itemKeys = {
	go_build: "settings.storage.item.go_build",
	go_modules: "settings.storage.item.go_modules",
	npm: "settings.storage.item.npm",
	pnpm: "settings.storage.item.pnpm",
	nuget: "settings.storage.item.nuget",
	temp: "settings.storage.item.temp",
	temp_small: "settings.storage.item.temp_small",
	daemon_log: "settings.storage.item.daemon_log",
	artifacts: "settings.storage.item.artifacts",
	discarded: "settings.storage.item.discarded",
} as const;

function useFormats() {
	const { t, i18n } = useTranslation();
	const number = (value: number, unit?: "byte" | "kilobyte" | "megabyte" | "gigabyte", digits = 0) =>
		new Intl.NumberFormat(i18n.language, {
			maximumFractionDigits: digits,
			...(unit ? { style: "unit" as const, unit } : {}),
		}).format(value);
	// 1 GB is 1000^3 bytes, as in `ao disk`.
	const bytes = (value: number) => {
		if (value >= 1e9) return number(value / 1e9, "gigabyte", 2);
		if (value >= 1e6) return number(value / 1e6, "megabyte");
		if (value >= 1e3) return number(value / 1e3, "kilobyte");
		return number(value, "byte");
	};
	// A size that could not be read completely is only a lower bound.
	const size = (value: number, unknown: boolean) => {
		if (!unknown) return bytes(value);
		return value > 0 ? t("settings.storage.atLeast", { size: bytes(value) }) : t("settings.storage.sizeUnknown");
	};
	const date = (value: string) => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }).format(new Date(value));
	const dateTime = (value: string) =>
		new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
	const state = (value: string) => (value in stateKeys ? t(stateKeys[value as keyof typeof stateKeys]) : value);
	return { t, number, bytes, size, date, dateTime, state };
}

function Detail({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={cn("text-xs leading-4 text-muted-foreground", className)}>{children}</div>;
}

const cellClass = "align-top whitespace-normal break-words";

function WorktreeRow({ row }: { row: DiskReportWorktree }) {
	const { t, number, bytes, size, date, state } = useFormats();
	const git = row.git;
	const gitParts: string[] = [];
	if (git.status === "clean") gitParts.push(t("settings.storage.git.clean"));
	if (git.status === "unknown") gitParts.push(t("settings.storage.git.unknown"));
	if (git.status === "none") gitParts.push(t("settings.storage.git.none"));
	if (git.changed > 0) gitParts.push(t("settings.storage.git.changed", { number: number(git.changed) }));
	if (git.untracked > 0) gitParts.push(t("settings.storage.git.untracked", { number: number(git.untracked) }));
	if (git.status !== "unknown" && git.status !== "none") {
		if (git.unpushedUnknown) gitParts.push(t("settings.storage.git.pushUnknown"));
		else if (git.unpushed > 0) gitParts.push(t("settings.storage.git.unpushed", { number: number(git.unpushed) }));
	}
	if (git.detached) gitParts.push(t("settings.storage.git.detached"));
	if (git.locked) gitParts.push(t("settings.storage.git.locked"));

	// The rule names the pull requests that stand in the way.
	const unmerged = (row.pullRequests ?? [])
		.filter((pr) => pr.state === "open" || pr.state === "closed")
		.map((pr) => t(pr.state === "open" ? "settings.storage.pr.open" : "settings.storage.pr.closed", { number: String(pr.number) }))
		.join(", ");

	return (
		<TableRow className="border-border" data-testid="storage-worktree" data-known={row.known}>
			<TableCell className={cellClass}>
				<div className="font-medium" title={row.path}>
					{row.name}
				</div>
				<Detail>{row.projectId}</Detail>
				{row.known ? (
					<Detail>
						{row.sessionName || row.sessionId}
						{row.sessionState ? ` · ${state(row.sessionState)}` : null}
					</Detail>
				) : (
					<>
						<div className="text-xs font-medium leading-4 text-status-in-review">{t("settings.storage.unknownToAo")}</div>
						{row.ownerSessionId ? (
							<Detail>
								{t("settings.storage.likelyOwner", { session: row.ownerSessionName || row.ownerSessionId })}
								{row.ownerState ? ` · ${state(row.ownerState)}` : null}
							</Detail>
						) : null}
					</>
				)}
				{row.outside ? <Detail>{t("settings.storage.outside")}</Detail> : null}
			</TableCell>
			<TableCell className={cn(cellClass, "tabular-nums")}>
				<div>{size(row.bytes, row.sizeUnknown)}</div>
				{row.rebuildableBytes > 0 ? (
					<Detail>{t("settings.storage.rebuildableSize", { size: bytes(row.rebuildableBytes) })}</Detail>
				) : null}
			</TableCell>
			<TableCell className={cellClass}>
				<div>{gitParts.join(", ")}</div>
				{row.lastActivity ? <Detail>{t("settings.storage.lastActivity", { date: date(row.lastActivity) })}</Detail> : null}
			</TableCell>
			<TableCell className={cellClass}>
				<div className={cn("font-medium", verdictTone[row.verdict])}>{t(verdictKeys[row.verdict])}</div>
				{row.rule ? <Detail>{t(ruleKeys[row.rule], { list: unmerged, files: row.packageFiles })}</Detail> : null}
				{(row.processes ?? []).length > 0 ? <Detail>{(row.processes ?? []).join(", ")}</Detail> : null}
			</TableCell>
		</TableRow>
	);
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex items-baseline justify-between gap-3">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="text-right tabular-nums">{children}</dd>
		</div>
	);
}

function ReportBody({ report }: { report: DiskReport }) {
	const { t, number, bytes, size } = useFormats();
	const totals = report.totals;
	const items = [...(report.caches ?? []), ...(report.temp ?? []), ...(report.data ?? [])];
	const worktrees = [...(report.worktrees ?? [])].sort((a, b) => b.bytes - a.bytes);
	return (
		<>
			<dl className="settings-content-row flex w-full flex-col gap-1 text-sm">
				<Figure label={t("settings.storage.worktrees")}>
					{`${number(totals.worktrees)} · ${bytes(totals.worktreeBytes)}`}
				</Figure>
				<Figure label={t("settings.storage.rebuildable")}>{bytes(totals.rebuildableBytes)}</Figure>
				<Figure label={t("settings.storage.unknownToAo")}>
					{`${number(totals.unknownWorktrees)} · ${bytes(totals.unknownBytes)}`}
				</Figure>
				<Figure label={t("settings.storage.removable")}>{bytes(totals.removableBytes)}</Figure>
				<Figure label={t("settings.storage.caches")}>{bytes(totals.cacheBytes)}</Figure>
				<Figure label={t("settings.storage.temp")}>{bytes(totals.tempBytes)}</Figure>
				{report.database ? (
					<Figure label={t("settings.storage.database")}>{bytes(report.database.bytes)}</Figure>
				) : null}
				{report.disk ? (
					<Figure label={t("settings.storage.freeSpace")}>
						{t("settings.storage.freeOf", { free: bytes(report.disk.freeBytes), total: bytes(report.disk.totalBytes) })}
					</Figure>
				) : null}
			</dl>
			{worktrees.length > 0 ? (
				<div className="settings-content-row">
					<Table>
						<TableHeader className="[&_tr]:border-border">
							<TableRow>
								<TableHead>{t("settings.storage.column.worktree")}</TableHead>
								<TableHead>{t("settings.storage.column.size")}</TableHead>
								<TableHead>{t("settings.storage.column.git")}</TableHead>
								<TableHead>{t("settings.storage.column.verdict")}</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{worktrees.map((row) => (
								<WorktreeRow key={row.path} row={row} />
							))}
						</TableBody>
					</Table>
				</div>
			) : null}
			{items.length > 0 ? (
				<div className="settings-content-row">
					<Table>
						<TableHeader className="[&_tr]:border-border">
							<TableRow>
								<TableHead>{t("settings.storage.other")}</TableHead>
								<TableHead>{t("settings.storage.column.size")}</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{items.map((item) => (
								<TableRow key={`${item.key}:${item.path}`} className="border-border">
									<TableCell className={cellClass}>
										<div>{item.key in itemKeys ? t(itemKeys[item.key as keyof typeof itemKeys]) : item.key}</div>
										<Detail className="break-all font-mono">{item.path}</Detail>
									</TableCell>
									<TableCell className={cn(cellClass, "tabular-nums")}>{size(item.bytes, item.sizeUnknown)}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			) : null}
			{(report.leftovers ?? []).length > 0 ? (
				<div className="settings-content-row">
					<Table>
						<TableHeader className="[&_tr]:border-border">
							<TableRow>
								<TableHead>{t("settings.storage.leftovers")}</TableHead>
								<TableHead>{t("settings.storage.column.size")}</TableHead>
								<TableHead>{t("settings.storage.column.cleanup")}</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{(report.leftovers ?? []).map((item) => (
								<TableRow key={item.path} className="border-border">
									<TableCell className={cellClass}>
										<Detail className="break-all font-mono">{item.path}</Detail>
										<Detail>{item.reason}</Detail>
									</TableCell>
									<TableCell className={cn(cellClass, "tabular-nums")}>{size(item.bytes, item.sizeUnknown)}</TableCell>
									<TableCell className={cellClass}>
										{item.cleanup === "would_remove"
											? t("settings.storage.cleanup.would_remove")
											: t("settings.storage.cleanup.kept", { reason: item.keptBecause ?? "" })}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			) : null}
			{report.database && (report.database.tables ?? []).length > 0 ? (
				<div className="settings-content-row">
					<Table>
						<TableHeader className="[&_tr]:border-border">
							<TableRow>
								<TableHead>{t("settings.storage.tables")}</TableHead>
								<TableHead>{t("settings.storage.column.size")}</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{(report.database.tables ?? []).map((table) => (
								<TableRow key={table.name} className="border-border">
									<TableCell className={cellClass}>
										<div className="font-mono">{table.name}</div>
										<Detail>{t("settings.storage.tableRows", { rows: number(table.rows) })}</Detail>
									</TableCell>
									<TableCell className={cn(cellClass, "tabular-nums")}>
										{t("settings.storage.approx", { size: bytes(table.approxBytes) })}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			) : null}
			{(report.warnings ?? []).length > 0 ? (
				<div className="settings-content-row flex flex-col gap-1">
					<div className="text-sm text-status-in-review">{t("settings.storage.warnings")}</div>
					{(report.warnings ?? []).map((warning) => (
						<Detail key={warning} className="break-all">
							{warning}
						</Detail>
					))}
				</div>
			) : null}
		</>
	);
}

/** What uses the disk, the limits on it, and a Go cache trim that removes only what is confirmed. */
export function StorageSection() {
	const { t, bytes, dateTime } = useFormats();
	const { state, loading, busy, actionError, loadError, measure, cancel } = useDiskReport();
	const report = state?.report;
	const running = state?.running ?? false;
	const failure = actionError ?? (state?.error ? t("settings.storage.failed", { error: state.error }) : null);

	let description: ReactNode = report
		? t("settings.storage.measuredAt", { time: dateTime(report.generatedAt) })
		: t("settings.storage.never");
	if (running) description = t("settings.storage.measuring", { step: state?.step ?? "" });
	// Opening the page must not announce an alert: only what was asked for does.
	if (loadError) description = <span className="text-error">{loadError}</span>;
	if (failure) {
		description = (
			<span role="alert" className="text-error">
				{failure}
			</span>
		);
	}

	return (
		<SettingsSection title={t("settings.storage")} grouped testId="storage-section">
			<SettingsRow label={t("settings.storage.label")} description={description}>
				<Button variant="outline" size="sm" disabled={loading || busy} onClick={running ? cancel : measure}>
					{running
						? t("settings.storage.cancel")
						: report
							? t("settings.storage.measureAgain")
							: t("settings.storage.measure")}
				</Button>
			</SettingsRow>
			<StorageLimitRows />
			<StorageCleanup bytes={bytes} />
			{report ? <ReportBody report={report} /> : null}
		</SettingsSection>
	);
}
