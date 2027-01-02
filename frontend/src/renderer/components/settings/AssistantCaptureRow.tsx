import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAssistantCapture } from "../../hooks/useAssistant";
import { useImageAttachments } from "../../hooks/useImageAttachments";
import { apiErrorMessage } from "../../lib/api-client";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./SettingsRow";

/**
 * Hand the assistant a line or photos. What is typed stays in the field until it has
 * arrived, so a failed hand-over loses nothing.
 */
export function AssistantCaptureRow() {
	const { t } = useTranslation();
	const capture = useAssistantCapture();
	const photos = useImageAttachments();
	const [text, setText] = useState("");
	const [done, setDone] = useState(false);
	const picker = useRef<HTMLInputElement>(null);
	const empty = !text.trim() && photos.attachments.length === 0;

	const send = () => {
		if (empty || capture.isPending) return;
		setDone(false);
		capture.mutate(
			{ text: text.trim(), attachments: photos.toPayload() },
			{
				onSuccess: () => {
					setText("");
					photos.clear();
					setDone(true);
				},
			},
		);
	};

	return (
		<SettingsRow
			label={t("settings.assistant.capture.label")}
			description={
				capture.error ? (
					<span role="alert" className="text-error">{apiErrorMessage(capture.error)}</span>
				) : photos.error ? (
					<span role="alert" className="text-error">{photos.error}</span>
				) : done ? (
					t("settings.assistant.capture.sent")
				) : (
					t("settings.assistant.capture.description")
				)
			}
		>
			<div className="flex flex-col items-end gap-2">
				<Input
					aria-label={t("settings.assistant.capture.label")}
					className="w-72"
					value={text}
					placeholder={t("settings.assistant.capture.placeholder")}
					onChange={(event) => {
						setDone(false);
						setText(event.target.value);
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") send();
					}}
				/>
				{photos.attachments.length > 0 ? (
					<ul className="flex gap-1">
						{photos.attachments.map((photo, index) => (
							<li key={photo.id}>
								<button
									type="button"
									aria-label={t("settings.assistant.capture.removePhoto", { n: index + 1 })}
									onClick={() => photos.remove(photo.id)}
								>
									<img alt="" src={photo.dataUrl} className="size-8 rounded object-cover" />
								</button>
							</li>
						))}
					</ul>
				) : null}
				<div className="flex gap-2">
					<input
						ref={picker}
						hidden
						multiple
						type="file"
						accept="image/png,image/jpeg,image/gif,image/webp"
						aria-label={t("settings.assistant.capture.photo")}
						onChange={(event) => {
							void photos.addFiles(Array.from(event.target.files ?? []));
							event.target.value = "";
						}}
					/>
					<Button type="button" variant="secondary" onClick={() => picker.current?.click()}>
						{t("settings.assistant.capture.photo")}
					</Button>
					<Button type="button" disabled={empty || capture.isPending} onClick={send}>
						{t("settings.assistant.capture.send")}
					</Button>
				</div>
			</div>
		</SettingsRow>
	);
}
