import { useState } from "react";
import type { StandAutoItem } from "../../renderer/lib/stand-model";
import { Icon } from "../components/Icon";
import { Sheet } from "../components/Sheet";
import { describeError } from "../lib/api";
import { resetClock, resumesAt, SWITCH_TO, switchToLabel, usagePromptTitle, useLimitPromptActions, useLimitPrompts, WAIT_FOR_RESET, type LimitOption } from "../lib/limit-prompts";

const percent = (value: number | null | undefined) => (value == null ? "–" : `${Math.round(value)}%`);

/**
 * The switch-or-wait question of a usage limit, as the desktop asks it: move the
 * stopped sessions to another signed-in account, or wait for the reset. It is
 * answered here, so this item never sends the person to a chat.
 */
export function UsageLimitSheet({ item, onClose }: { item: StandAutoItem; onClose: () => void }) {
	const title = usagePromptTitle(item.title);
	return (
		<Sheet className="pwa-stand-sheet" history label={title} onClose={onClose}>
			{(close) => <LimitBody item={item} onClose={close} title={title} />}
		</Sheet>
	);
}

function LimitBody({ item, title, onClose }: { item: StandAutoItem; title: string; onClose: () => void }) {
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
		request.then(onClose, (failure: unknown) => setError(describeError(failure)));
	}

	return (
		<>
			<div className="pwa-sheet-top">
				<div aria-hidden="true" className="pwa-grab" data-grab />
				<button aria-label="Close" className="pwa-sheet-close" onClick={onClose} type="button">
					<Icon name="close" size={22} />
				</button>
			</div>
			<div className="pwa-sheet-scroll">
				<p className="pwa-meta">
					<i aria-hidden="true" className="pwa-dot" data-tone="needs" />
					{["Do now", item.projectName].filter(Boolean).join(" · ")}
				</p>
				<h2 className="pwa-detail-title">{title}</h2>
				{clock ? <p className="pwa-muted">{resumesAt(clock)}</p> : null}

				{prompt ? (
					<>
						<p className="pwa-muted">{prompt.sessions.length === 1 ? "1 session stopped" : `${prompt.sessions.length} sessions stopped`}</p>
						{usable.length > 0 ? (
							<>
								<p className="pwa-muted" id="pwa-limit-accounts">{SWITCH_TO}</p>
								<div aria-labelledby="pwa-limit-accounts" className="pwa-choice-list" role="radiogroup">
									{usable.map((option) => (
										<label className="pwa-choice" key={option.accountId}>
											<input checked={option.accountId === chosen?.accountId} disabled={busy} name="pwa-limit-account" onChange={() => setPicked(option.accountId)} type="radio" value={option.accountId} />
											<span>
												{option.email || "Account"}
												<br />
												<small className="pwa-muted">{`5h ${percent(option.fiveHourUsedPercent)} · week ${percent(option.weeklyUsedPercent)}`}</small>
											</span>
											<Icon name="check" size={22} />
										</label>
									))}
								</div>
							</>
						) : (
							<p className="pwa-muted">No other account has room. The sessions go on by themselves after the reset.</p>
						)}
					</>
				) : prompts.isPending ? (
					<p className="pwa-muted">Loading…</p>
				) : (
					<p className="pwa-muted">There is no other signed-in account to switch to. The sessions go on by themselves after the reset.</p>
				)}

				{error ? <p className="pwa-error" role="alert">{error}</p> : null}
			</div>
			<div className="pwa-sheet-actions">
				<div className="pwa-options">
					{chosen ? (
						<button className="pwa-button pwa-button-big pwa-button-primary" disabled={busy} onClick={() => settle(switchTo.mutateAsync({ promptId: item.key, accountId: chosen.accountId }))} type="button">
							{switchToLabel(chosen.email || "this account")}
						</button>
					) : null}
					<button className={`pwa-button pwa-button-big ${chosen ? "pwa-button-secondary" : "pwa-button-primary"}`} disabled={busy} onClick={() => settle(wait.mutateAsync(item.key))} type="button">
						{WAIT_FOR_RESET}
					</button>
				</div>
			</div>
		</>
	);
}
