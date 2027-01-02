import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "@/components/app-icons";
import { apiClient } from "../lib/api-client";
import { Button } from "./ui/button";

/**
 * "Where was I": when a project is opened after three days or more, one line on where
 * it stopped and the next step. The daemon builds it from facts it already has and
 * answers with nothing on a short absence, a first visit, or while the assistant is
 * off. Opening the project is what records the visit, so it is asked once per project
 * per mount (a second ask would find the visit just recorded); the line stays until
 * dismissed.
 */
export function WhereWasIStrip({ projectId }: { projectId: string }) {
	const { t } = useTranslation();
	const [shown, setShown] = useState<{ projectId: string; line: string } | undefined>();
	const asked = useRef<string | undefined>(undefined);

	useEffect(() => {
		if (asked.current === projectId) return;
		asked.current = projectId;
		void Promise.resolve()
			.then(() => apiClient.POST("/api/v1/assistant/projects/{projectId}/visit", { params: { path: { projectId } } }))
			.then(({ data }) => {
				if (data?.line) setShown({ projectId, line: data.line });
			})
			.catch(() => undefined); // a missing line is never an error worth showing
	}, [projectId]);

	if (!shown || shown.projectId !== projectId) return null;
	return (
		<div className="flex items-center gap-2 border-b border-border bg-interactive-hover px-4 py-2 text-sm text-foreground" data-testid="where-was-i" role="status">
			<p className="min-w-0 flex-1 break-words">{shown.line}</p>
			<Button aria-label={t("whereWasI.dismiss")} onClick={() => setShown(undefined)} size="icon-xs" variant="quiet">
				<X aria-hidden="true" />
			</Button>
		</div>
	);
}
