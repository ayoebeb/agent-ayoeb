import { Page } from "../components/Page";
import { Skeleton } from "../components/Skeleton";
import { ErrorNotice } from "../components/ErrorNotice";
import { accountName, highestUse, resetText, useAgentAccounts, useSwitchAccount, windowName, type Account } from "../lib/accounts";
import { describeError } from "../lib/api";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";

/** Het gebruik per account, en het wisselen van account voor nieuwe agents. Is een limiet bereikt, dan vraagt Ayo het zelf ook. */
export function UsagePage() {
	const accounts = useAgentAccounts();
	const switchAccount = useSwitchAccount();
	const { online } = useReach();
	const all = accounts.data ?? [];

	function use(account: Account, label: string) {
		if (!online) {
			showToast(NOT_REACHABLE, { tone: "error" });
			return;
		}
		switchAccount.mutate(account.id, {
			onSuccess: () => showToast(`${label} wordt nu gebruikt`),
			onError: (failure) => showToast(describeError(failure), { tone: "error" }),
		});
	}

	return (
		<Page label="Gebruik" title="Gebruik">
			<p className="pwa-list-pad">Is een limiet bereikt, dan vraagt Ayo of je wilt wisselen.</p>
			{accounts.isPending ? <Skeleton /> : null}
			{accounts.isError && !accounts.data ? <ErrorNotice error={accounts.error} onRetry={() => void accounts.refetch()} retrying={accounts.isFetching} /> : null}
			{accounts.isSuccess && all.length === 0 ? <p className="pwa-list-pad">Er is geen account ingelogd op je pc.</p> : null}
			{all.map((account) => {
				const same = all.filter((other) => other.provider === account.provider);
				const label = accountName(account, same.indexOf(account), same.length);
				const windows = account.limits?.windows ?? [];
				const worst = highestUse(account);
				return (
					<div className="pwa-gr pwa-card" key={account.id}>
						<div className="pwa-li" data-plain style={{ padding: 0, minHeight: 0 }}>
							<span className="pwa-li-x">
								<b>{label}</b>
								{account.email ? <small>{account.email}</small> : null}
								<small>{resetText(windows.find((entry) => entry.usedPercent === Math.max(...windows.map((other) => other.usedPercent)))) || (windows.length === 0 ? "Gebruik niet bekend" : "")}</small>
							</span>
							<b>{worst === undefined ? "–" : `${worst}%`}</b>
						</div>
						{windows.map((entry) => (
							<div key={entry.id} style={{ marginTop: 10 }}>
								<span className="pwa-small">{windowName(entry)}: {Math.round(entry.usedPercent)}%</span>
								<div aria-hidden="true" className="pwa-bar">
									<i data-hot={entry.usedPercent >= 85 || undefined} style={{ width: `${Math.min(100, entry.usedPercent)}%` }} />
								</div>
							</div>
						))}
						{account.problem ? <p className="pwa-small" style={{ marginTop: 10, color: "var(--wa)" }}>{account.problem}</p> : null}
						{same.length > 1 ? (
							<div className="pwa-ops">
								<button className="pwa-bt" disabled={account.default || switchAccount.isPending} onClick={() => use(account, label)} type="button">
									{account.default ? "In gebruik" : "Gebruik dit account"}
								</button>
							</div>
						) : null}
					</div>
				);
			})}
		</Page>
	);
}
