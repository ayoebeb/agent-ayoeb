import { useState } from "react";
import type { StandAutoItem } from "../../renderer/lib/stand-model";
import { describeError } from "../lib/api";
import { resetClock, resumesAt, SWITCH_TO, switchToLabel, usagePromptTitle, useLimitPromptActions, useLimitPrompts, WAIT_FOR_RESET, type LimitOption } from "../lib/limit-prompts";
import { Sheet } from "./Sheet";

const percent = (value: number | null | undefined) => (value == null ? "–" : `${Math.round(value)}%`);

/**
 * De vraag bij een bereikte gebruikslimiet: zet de gestopte agents op een ander account, of wacht tot de limiet
 * weer vol is. Hij wordt hier beantwoord, dus dit stuurt je nooit naar een chat.
 */
export function LimitSheet({ item, onClose }: { item: StandAutoItem; onClose: () => void }) {
	const title = usagePromptTitle(item.title);
	return (
		<Sheet label={title} onClose={onClose}>
			{(close) => <LimitBody close={close} item={item} title={title} />}
		</Sheet>
	);
}

function LimitBody({ item, title, close }: { item: StandAutoItem; title: string; close: () => void }) {
	const prompts = useLimitPrompts(true);
	const { switchTo, wait } = useLimitPromptActions();
	const prompt = prompts.data?.find((entry) => entry.id === item.key);
	const usable = (prompt?.options ?? []).filter((option) => !option.full);
	const [picked, setPicked] = useState<string>();
	const chosen: LimitOption | undefined = usable.find((option) => option.accountId === picked) ?? usable[0];
	const [error, setError] = useState<string>();
	const busy = switchTo.isPending || wait.isPending;
	const clock = resetClock(prompt?.resetsAt ?? item.resumesAt);

	function settle(request: Promise<unknown>) {
		setError(undefined);
		request.then(close, (failure: unknown) => setError(describeError(failure)));
	}

	return (
		<>
			<h2>{title}</h2>
			{clock ? <p className="pwa-card-d">{resumesAt(clock)}</p> : null}
			{prompt ? (
				<>
					<p className="pwa-small" style={{ marginTop: 6 }}>{prompt.sessions.length === 1 ? "1 agent is gestopt" : `${prompt.sessions.length} agents zijn gestopt`}</p>
					{usable.length > 0 ? (
						<>
							<p className="pwa-lb" id="pwa-limit-accounts">{SWITCH_TO}</p>
							<div aria-labelledby="pwa-limit-accounts" className="pwa-pk" role="radiogroup">
								{usable.map((option) => (
									<button aria-checked={option.accountId === chosen?.accountId} disabled={busy} key={option.accountId} onClick={() => setPicked(option.accountId)} role="radio" type="button" aria-pressed={undefined} style={option.accountId === chosen?.accountId ? { boxShadow: "inset 0 0 0 2.5px var(--ac)" } : undefined}>
										<span>
											{option.email || "Account"}
											<br />
											<small className="pwa-mu">{`5 uur ${percent(option.fiveHourUsedPercent)} · week ${percent(option.weeklyUsedPercent)}`}</small>
										</span>
									</button>
								))}
							</div>
						</>
					) : (
						<p className="pwa-card-d" style={{ marginTop: 10 }}>Geen ander account heeft nog ruimte. De agents gaan vanzelf door als de limiet weer vol is.</p>
					)}
				</>
			) : prompts.isPending ? (
				<p className="pwa-card-d">Even laden…</p>
			) : (
				<p className="pwa-card-d" style={{ marginTop: 10 }}>Er is geen ander account om naar te wisselen. De agents gaan vanzelf door als de limiet weer vol is.</p>
			)}
			{error ? <p className="pwa-msg-err" role="alert" style={{ marginTop: 10 }}>{error}</p> : null}
			<div className="pwa-ops">
				{chosen ? (
					<button className="pwa-bt" data-p disabled={busy} onClick={() => settle(switchTo.mutateAsync({ promptId: item.key, accountId: chosen.accountId }))} type="button">
						{switchToLabel(chosen.email || "dit account")}
					</button>
				) : null}
				<button className="pwa-bt" data-p={!chosen || undefined} disabled={busy} onClick={() => settle(wait.mutateAsync(item.key))} type="button">
					{WAIT_FOR_RESET}
				</button>
			</div>
		</>
	);
}
