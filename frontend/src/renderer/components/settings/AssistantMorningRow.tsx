import { useState } from "react";
import { useTranslation } from "react-i18next";
import { type MorningLevel, useMorning, useMorningUpdate } from "../../hooks/useMorning";
import { apiErrorMessage } from "../../lib/api-client";
import { Input } from "../ui/input";
import { SettingsOptionMenu, type SettingsOption } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";

const LEVELS: MorningLevel[] = ["daily", "every_other_day", "stopped"];

/**
 * The morning card: its time (empty is off) and how often it comes. The card's own
 * "Minder hiervan" button steps the frequency down; here the owner sets it back, in
 * plain words.
 */
export function AssistantMorningRows() {
	const { t } = useTranslation();
	const { data } = useMorning();
	const update = useMorningUpdate();
	const [draft, setDraft] = useState<string | null>(null);
	if (!data) return null;

	const commit = () => {
		if (draft !== null && draft !== data.time) update.mutate({ time: draft });
		setDraft(null);
	};
	const options: SettingsOption<string>[] = LEVELS.map((level) => ({
		value: level,
		label: t(`settings.assistant.morning.level.${level}`),
	}));
	const failure = update.error;

	return (
		<>
			<SettingsRow
				label={t("settings.assistant.morning.label")}
				description={
					failure ? (
						<span role="alert" className="text-error">{apiErrorMessage(failure)}</span>
					) : data.time ? (
						t("settings.assistant.morning.description")
					) : (
						t("settings.assistant.morning.off")
					)
				}
			>
				<Input
					type="time"
					aria-label={t("settings.assistant.morning.label")}
					className="w-32"
					value={draft ?? data.time}
					disabled={update.isPending}
					onChange={(event) => setDraft(event.target.value)}
					onBlur={commit}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.currentTarget.blur();
					}}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.assistant.morning.often.label")}
				description={t(`settings.assistant.morning.often.${data.level}`)}
			>
				<SettingsOptionMenu
					aria-label={t("settings.assistant.morning.often.label")}
					value={data.level}
					options={options}
					onChange={(level) => update.mutate({ level: level as MorningLevel })}
					disabled={update.isPending}
				/>
			</SettingsRow>
		</>
	);
}
