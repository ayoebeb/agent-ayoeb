import { useTranslation } from "react-i18next";
import { useSettings, useUpdateStorageLimits, type StorageLimits } from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { SettingsOptionMenu, type SettingsOption } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";

/** Sizes in GB the menus offer; 0 is off. */
export const GO_CACHE_LIMIT_CHOICES = [5, 10, 20, 40];
export const MIN_FREE_DISK_CHOICES = [5, 10, 15, 30, 50];

/**
 * The disk limits the daemon keeps to: the Go build cache limit, three switches
 * (all off by default) for what AO may remove or rotate by itself, and the free
 * space a new worktree needs. Hidden on a
 * daemon that predates them, where the controls would do nothing.
 */
export function StorageLimitRows() {
	const { t } = useTranslation();
	const { settings, isLoading } = useSettings();
	const { update, saving, error } = useUpdateStorageLimits();
	const limits = settings?.storageLimits;
	if (!limits) return null;

	const disabled = isLoading || saving;
	const save = (change: Partial<StorageLimits>) => update({ ...limits, ...change });
	// A value set through the API outside the menu still shows as itself.
	const options = (choices: number[], current: number): SettingsOption<string>[] => [
		{ value: "0", label: t("settings.storage.limits.off") },
		...(current === 0 || choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b)).map(
			(size) => ({ value: String(size), label: t("settings.storage.limits.gb", { size }) }),
		),
	];

	return (
		<>
			<SettingsRow
				label={t("settings.storage.limits.removals.label")}
				description={t("settings.storage.limits.removals.description")}
			/>
			<SettingsRow
				label={t("settings.storage.limits.goCache.label")}
				description={
					error ? (
						<span role="alert" className="text-error">
							{error}
						</span>
					) : (
						t("settings.storage.limits.goCache.description")
					)
				}
			>
				<SettingsOptionMenu
					aria-label={t("settings.storage.limits.goCache.label")}
					value={String(limits.goCacheLimitGb)}
					options={options(GO_CACHE_LIMIT_CHOICES, limits.goCacheLimitGb)}
					onChange={(next) => save({ goCacheLimitGb: Number(next) })}
					disabled={disabled}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.storage.limits.autoClean.label")}
				description={t("settings.storage.limits.autoClean.description")}
			>
				<Switch
					aria-label={t("settings.storage.limits.autoClean.label")}
					checked={limits.goCacheAutoClean}
					onCheckedChange={(goCacheAutoClean) => save({ goCacheAutoClean })}
					disabled={disabled || limits.goCacheLimitGb === 0}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.storage.limits.sessionTemp.label")}
				description={t("settings.storage.limits.sessionTemp.description")}
			>
				<Switch
					aria-label={t("settings.storage.limits.sessionTemp.label")}
					checked={limits.sessionTempAutoClean}
					onCheckedChange={(sessionTempAutoClean) => save({ sessionTempAutoClean })}
					disabled={disabled}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.storage.limits.logRotation.label")}
				description={t("settings.storage.limits.logRotation.description")}
			>
				<Switch
					aria-label={t("settings.storage.limits.logRotation.label")}
					checked={limits.daemonLogRotation}
					onCheckedChange={(daemonLogRotation) => save({ daemonLogRotation })}
					disabled={disabled}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.storage.limits.minFree.label")}
				description={t("settings.storage.limits.minFree.description")}
			>
				<SettingsOptionMenu
					aria-label={t("settings.storage.limits.minFree.label")}
					value={String(limits.minFreeDiskGb)}
					options={options(MIN_FREE_DISK_CHOICES, limits.minFreeDiskGb)}
					onChange={(next) => save({ minFreeDiskGb: Number(next) })}
					disabled={disabled}
				/>
			</SettingsRow>
		</>
	);
}
