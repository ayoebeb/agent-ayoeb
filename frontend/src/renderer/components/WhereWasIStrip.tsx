import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, X } from "@/components/app-icons";
import { apiClient } from "../lib/api-client";
import { requestStandCard } from "../lib/stand-open";
import { userHasActed } from "../lib/user-acted";
import { Button } from "./ui/button";

type Shown = { projectId: string; line: string; target?: { kind: "card" | "session"; projectId: string; id: string } };

/**
 * "Where was I": when the owner opens a project after three days or more, one line on
 * the last work and the next step. The daemon builds it from names the owner knows
 * (card titles, chat names) and keeps it until the owner closes it or opens what it
 * points at, so it is asked again each time the project is shown. Only a project the
 * owner opened counts as a visit: the daemon is told when nothing was touched yet
 * (the app coming back on the last used project).
 */
export function WhereWasIStrip({ projectId }: { projectId: string }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const [shown, setShown] = useState<Shown | undefined>();
	const asked = useRef<string | undefined>(undefined);

	useEffect(() => {
		if (asked.current === projectId) return;
		asked.current = projectId;
		void Promise.resolve()
			.then(() => apiClient.POST("/api/v1/assistant/projects/{projectId}/visit", { params: { path: { projectId } }, body: { opened: userHasActed() } }))
			.then(({ data }) => {
				if (data?.line) setShown({ projectId, line: data.line, target: data.target as Shown["target"] });
			})
			.catch(() => undefined); // a missing line is never an error worth showing
	}, [projectId]);

	if (!shown || shown.projectId !== projectId) return null;

	const close = () => {
		setShown(undefined);
		void Promise.resolve()
			.then(() => apiClient.POST("/api/v1/assistant/projects/{projectId}/visit/close", { params: { path: { projectId } } }))
			.catch(() => undefined);
	};
	const open = () => {
		const target = shown.target;
		close();
		if (!target) return;
		if (target.kind === "card") requestStandCard({ hostId: "local", projectId: target.projectId, id: target.id });
		else void navigate({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: target.projectId, sessionId: target.id } });
	};

	return (
		<div className="flex items-center gap-2 border-b border-border bg-interactive-hover px-4 py-2 text-sm text-foreground" data-testid="where-was-i" role="status">
			{shown.target ? (
				<button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={open} type="button">
					<span className="min-w-0 flex-1 break-words">{shown.line}</span>
					<ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
				</button>
			) : (
				<p className="min-w-0 flex-1 break-words">{shown.line}</p>
			)}
			<Button aria-label={t("whereWasI.dismiss")} onClick={close} size="icon-xs" variant="quiet">
				<X aria-hidden="true" />
			</Button>
		</div>
	);
}
