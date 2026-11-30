import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useConversationCommands } from "../../hooks/useConversation";
import { crewConversationQueryKey, usePendingRequest } from "../../hooks/useCrew";
import type { ConversationActivity, DecisionOption } from "../../types/conversation";
import { Button } from "../ui/button";

/**
 * The standing grant whose scope is known: one the provider's id scopes to the
 * session, or Claude Code's own narrow rule. The decision kind does not say how
 * far a grant reaches (Hermes' permanent grant and a class or server wide one
 * carry the same kind), so anything else stays in the chat.
 */
function standingGrant(decisions: DecisionOption[], harness?: string) {
	const standing = decisions.filter((decision) => decision.kind === "allow_always");
	const session = standing.find((decision) => decision.id === "allow_session" || decision.id === "acceptForSession");
	if (session) return { decision: session, label: "crew.approval.allowSession" as const };
	const claude = harness === "claude-code" ? standing.find((decision) => decision.id === "allow_always") : undefined;
	return claude ? { decision: claude, label: "crew.approval.always" as const } : undefined;
}

/**
 * A command or edit a chat worker waits on, answered where it is read. Only what
 * the provider offers is shown, by its meaning (allow once, deny, standing grant)
 * in our own words and sentence case, sending the provider's own decision id. The
 * provider's wording under the buttons says what a standing grant covers. Only a
 * person's click answers.
 */
export function ApprovalPrompt({ approval, harness, hostId, onOpenChat, sessionId }: {
	approval: ConversationActivity;
	/** The worker's agent, which decides what a standing grant's id means. */
	harness?: string;
	hostId?: string;
	onOpenChat: () => void;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const commands = useConversationCommands(sessionId, hostId);
	// Tied to the request it answers: once the daemon moves on to another request the
	// old outcome no longer applies, so a failed answer never disables the next one.
	const [outcome, setOutcome] = useState<{ requestId: string; status: "sending" | "failed" }>();
	const decisions = approval.decisions ?? [];
	const allow = decisions.find((decision) => decision.kind === "allow_once");
	const deny = decisions.find((decision) => decision.kind === "reject_once");
	const standing = standingGrant(decisions, harness);
	const requestId = approval.requestId;
	const current = outcome && outcome.requestId === requestId ? outcome.status : undefined;
	const sending = current === "sending";
	const answer = async (decisionId: string) => {
		if (!requestId) return;
		setOutcome({ requestId, status: "sending" });
		try {
			await commands.resolveAsync(requestId, decisionId);
		} catch {
			// The daemon refused or could not be reached: show it and offer the same request again.
			setOutcome({ requestId, status: "failed" });
			return;
		}
		window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: crewConversationQueryKey(sessionId, hostId) }), 800);
	};
	return (
		<div className="mt-1.5 flex flex-col gap-1.5 rounded-md bg-interactive-hover px-2 py-1.5" data-testid="crew-approval">
			<div className="flex flex-wrap items-center gap-1.5">
				{requestId && allow ? (
					<Button disabled={sending} onClick={() => void answer(allow.id)} size="xs" variant="secondary">
						{t("crew.approval.allowOnce")}
					</Button>
				) : null}
				{requestId && standing ? (
					<Button disabled={sending} onClick={() => void answer(standing.decision.id)} size="xs" title={standing.decision.label} variant="secondary">
						{t(standing.label)}
					</Button>
				) : null}
				{requestId && deny ? (
					<Button disabled={sending} onClick={() => void answer(deny.id)} size="xs" variant="destructive-ghost">
						{t("crew.approval.deny")}
					</Button>
				) : null}
				<Button onClick={onOpenChat} size="xs" variant="quiet">
					{t("crew.approval.openChat")}
				</Button>
				{sending ? <span className="text-caption text-passive" role="status">{t("crew.approval.sending")}</span> : null}
				{current === "failed" ? <span className="text-caption text-destructive" role="alert">{t("crew.approval.failed")}</span> : null}
			</div>
			{requestId && standing?.decision.label ? <p className="break-words text-caption text-passive">{standing.decision.label}</p> : null}
		</div>
	);
}

/** A structured question is answered in the worker's chat, where its form lives. */
export function QuestionPrompt({ onOpenChat }: { onOpenChat: () => void }) {
	const { t } = useTranslation();
	return (
		<div className="mt-1.5" data-testid="crew-question">
			<Button onClick={onOpenChat} size="xs" variant="secondary">
				{t("crew.approval.answerInChat")}
			</Button>
		</div>
	);
}

/**
 * The pending request of a waiting worker the Stand has no crew row for: another
 * project's, a linked computer's, or Home's. A Terminal worker has no
 * conversation, so nothing shows and its row opens the terminal.
 */
export function WaitingWorkerRequest({ harness, hostId, onOpenChat, sessionId }: {
	harness?: string;
	hostId?: string;
	onOpenChat: () => void;
	sessionId: string;
}) {
	const pending = usePendingRequest(sessionId, hostId, true, true);
	const request = pending?.approval ?? pending?.question;
	if (!request) return null;
	return (
		<div className="pl-4">
			<p className="mt-1 line-clamp-3 break-words text-sm text-muted-foreground" title={request.summary}>
				{request.summary}
			</p>
			{pending?.approval ? (
				<ApprovalPrompt approval={pending.approval} harness={harness} hostId={hostId} onOpenChat={onOpenChat} sessionId={sessionId} />
			) : (
				<QuestionPrompt onOpenChat={onOpenChat} />
			)}
		</div>
	);
}
