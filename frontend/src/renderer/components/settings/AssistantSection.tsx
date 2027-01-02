import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useAssistant, useAssistantActions, type AssistantState } from "../../hooks/useAssistant";
import { apiErrorMessage } from "../../lib/api-client";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { AssistantCaptureRow } from "./AssistantCaptureRow";
import { AssistantMorningRows } from "./AssistantMorningRow";
import { SettingsOptionMenu, type SettingsOption } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/** Daily caps the owner can pick; a value set through the API outside the menu still shows as itself. */
export const ASSISTANT_DAILY_CAP_CHOICES = [3, 6, 12, 25, 50, 100];
const EFFORT_CHOICES = ["low", "medium", "high"];

/** A text setting that is saved when the owner leaves the field, and only if it changed. */
function SavedTextField({
	label,
	value,
	placeholder,
	disabled,
	onSave,
}: {
	label: string;
	value: string;
	placeholder?: string;
	disabled?: boolean;
	onSave: (next: string) => void;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const shown = draft ?? value;
	const commit = () => {
		if (draft !== null && draft.trim() !== value) onSave(draft.trim());
		setDraft(null);
	};
	return (
		<Input
			aria-label={label}
			className="w-72"
			value={shown}
			placeholder={placeholder}
			disabled={disabled}
			onChange={(event) => setDraft(event.target.value)}
			onBlur={commit}
			onKeyDown={(event) => {
				if (event.key === "Enter") event.currentTarget.blur();
			}}
		/>
	);
}

function NoteRow({ note, busy, onEdit, onForget }: {
	note: AssistantState["notes"][number];
	busy: boolean;
	onEdit: (id: string, text: string) => void;
	onForget: (id: string) => void;
}) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState<string | null>(null);
	return (
		<SettingsRow
			label={
				draft === null
					? note.text
					: <Input aria-label={t("settings.assistant.notes.editLabel")} value={draft} onChange={(e) => setDraft(e.target.value)} />
			}
		>
			<div className="flex gap-2">
				{draft === null ? (
					<Button type="button" variant="secondary" disabled={busy} onClick={() => setDraft(note.text)}>
						{t("settings.assistant.notes.edit")}
					</Button>
				) : (
					<Button
						type="button"
						variant="secondary"
						disabled={busy || draft.trim() === ""}
						onClick={() => {
							onEdit(note.id, draft.trim());
							setDraft(null);
						}}
					>
						{t("settings.assistant.notes.save")}
					</Button>
				)}
				<Button type="button" variant="secondary" disabled={busy} onClick={() => onForget(note.id)}>
					{t("settings.assistant.notes.forget")}
				</Button>
			</div>
		</SettingsRow>
	);
}

/**
 * The personal assistant in one place: the switch that turns all of it off, its
 * settings, how much it ran today, and the short lines it remembers, which the
 * owner can correct or delete. Everything is daemon-owned, so the phone and
 * this screen agree. Hidden on a daemon that predates the assistant.
 */
export function AssistantSection() {
	const { t } = useTranslation();
	const { data } = useAssistant();
	const { update, editNote, forgetNote, forgetAll } = useAssistantActions();
	const [confirmingForgetAll, setConfirmingForgetAll] = useState(false);
	if (!data) return null;

	const busy = update.isPending || editNote.isPending || forgetNote.isPending || forgetAll.isPending;
	const failure = [update, editNote, forgetNote, forgetAll].find((m) => m.error)?.error;
	const caps = ASSISTANT_DAILY_CAP_CHOICES.includes(data.dailyRunCap)
		? ASSISTANT_DAILY_CAP_CHOICES
		: [...ASSISTANT_DAILY_CAP_CHOICES, data.dailyRunCap].sort((a, b) => a - b);
	const capOptions: SettingsOption<string>[] = caps.map((cap) => ({
		value: String(cap),
		label: t("settings.assistant.cap.option", { count: cap }),
	}));
	const efforts = data.effort && !EFFORT_CHOICES.includes(data.effort) ? [...EFFORT_CHOICES, data.effort] : EFFORT_CHOICES;
	const effortOptions: SettingsOption<string>[] = efforts.map((effort) => ({ value: effort, label: effort }));

	return (
		<SettingsSection title={t("settings.assistant.section")} grouped>
			<SettingsRow
				label={t("settings.assistant.enabled.label")}
				description={
					failure
						? <span role="alert" className="text-error">{apiErrorMessage(failure)}</span>
						: t("settings.assistant.enabled.description")
				}
			>
				<Switch
					aria-label={t("settings.assistant.enabled.label")}
					checked={data.enabled}
					disabled={busy}
					onCheckedChange={(enabled) => update.mutate({ enabled })}
				/>
			</SettingsRow>
			{data.enabled ? <AssistantCaptureRow /> : null}
				{data.enabled ? <AssistantMorningRows /> : null}
			<SettingsRow
				label={t("settings.assistant.use.label")}
				description={
					data.use.nearLimit
						? t("settings.assistant.use.nearLimit")
						: t("settings.assistant.use.summary", {
								automatic: data.use.automatic,
								cap: data.use.cap,
								owner: data.use.owner,
							})
				}
			/>
			<SettingsRow
				label={t("settings.assistant.memoryFolder.label")}
				description={t("settings.assistant.memoryFolder.description")}
			>
				<SavedTextField
					label={t("settings.assistant.memoryFolder.label")}
					value={data.memoryFolder}
					placeholder={t("settings.assistant.memoryFolder.placeholder")}
					disabled={busy}
					onSave={(memoryFolder) => update.mutate({ memoryFolder })}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.assistant.model.label")}
				description={t("settings.assistant.model.description")}
			>
				<SavedTextField
					label={t("settings.assistant.model.label")}
					value={data.model}
					disabled={busy}
					onSave={(model) => update.mutate({ model })}
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.assistant.effort.label")}>
				<SettingsOptionMenu
					aria-label={t("settings.assistant.effort.label")}
					value={data.effort || "medium"}
					options={effortOptions}
					onChange={(effort) => update.mutate({ effort })}
					disabled={busy}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.assistant.cap.label")}
				description={t("settings.assistant.cap.description")}
			>
				<SettingsOptionMenu
					aria-label={t("settings.assistant.cap.label")}
					value={String(data.dailyRunCap)}
					options={capOptions}
					onChange={(next) => update.mutate({ dailyRunCap: Number(next) })}
					disabled={busy}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.assistant.notes.label")}
				description={data.notes.length === 0 ? t("settings.assistant.notes.empty") : t("settings.assistant.notes.description")}
			>
				{data.notes.length > 0 ? (
					confirmingForgetAll ? (
						<Button
							type="button"
							variant="secondary"
							disabled={busy}
							onClick={() => {
								forgetAll.mutate();
								setConfirmingForgetAll(false);
							}}
						>
							{t("settings.assistant.notes.forgetAllConfirm")}
						</Button>
					) : (
						<Button type="button" variant="secondary" disabled={busy} onClick={() => setConfirmingForgetAll(true)}>
							{t("settings.assistant.notes.forgetAll")}
						</Button>
					)
				) : null}
			</SettingsRow>
			{data.notes.map((note) => (
				<NoteRow
					key={note.id}
					note={note}
					busy={busy}
					onEdit={(id, text) => editNote.mutate({ id, text })}
					onForget={(id) => forgetNote.mutate(id)}
				/>
			))}
		</SettingsSection>
	);
}
