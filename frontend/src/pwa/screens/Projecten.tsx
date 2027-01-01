import { useMemo } from "react";
import { ErrorNotice } from "../components/ErrorNotice";
import { Icon } from "../components/Icon";
import { Leeg } from "../components/Leeg";
import { Mark } from "../components/Mark";
import { Offline } from "../components/Offline";
import { Skeleton } from "../components/Skeleton";
import { accountName, highestUse, useAgentAccounts } from "../lib/accounts";
import { useNav } from "../lib/nav";
import { useProjects, useWorkers, usePcOnline } from "../lib/queries";
import { usePhoneOnline } from "../lib/app-notices";
import { statusTone } from "../lib/status";
import { usePushState } from "../lib/use-push";
import { useVoorJou } from "../lib/use-voor-jou";

/** Je projecten: wat er per project wacht en loopt. Daaronder het gebruik van je accounts en de verbinding. */
export function Projecten() {
	const nav = useNav();
	const projects = useProjects();
	const workers = useWorkers();
	const accounts = useAgentAccounts();
	const { model } = useVoorJou();
	const pushState = usePushState();
	const phoneOnline = usePhoneOnline();
	const pc = usePcOnline();
	const online = phoneOnline ? pc : false;
	const list = useMemo(() => (projects.data ?? []).filter((project) => project.kind !== "scratch"), [projects.data]);
	const waiting = (id: string) => model.waits.filter((wait) => (wait.type === "item" ? wait.item.projectId : wait.auto.projectId) === id).length;
	const busy = (id: string) => (workers.data ?? []).filter((worker) => worker.projectId === id && statusTone(worker.status) === "working").length;
	// Per soort het account dat nu de standaard is: dat is waar je op draait.
	const active = (accounts.data ?? []).filter((account) => account.default);

	return (
		<>
			<Offline />
			{projects.isError && !projects.data ? <ErrorNotice error={projects.error} onRetry={() => void projects.refetch()} retrying={projects.isFetching} /> : null}
			{projects.isPending ? <Skeleton /> : null}
			{projects.isSuccess && list.length === 0 ? <Leeg title="Nog geen projecten">Voeg op je pc een project toe in Ayo, dan staat het hier.</Leeg> : null}
			{list.length > 0 ? (
				<div className="pwa-gr">
					{list.map((project) => {
						const n = waiting(project.id);
						const r = busy(project.id);
						return (
							<button className="pwa-li" data-tall key={project.id} onClick={() => nav.openProject(project.id)} type="button">
								<Mark id={project.id} name={project.name} />
								<span className="pwa-li-x">
									<b>{project.name}</b>
									<small>{r ? `${r} ${r > 1 ? "agents werken" : "agent werkt"}` : "Rustig"}</small>
								</span>
								{n ? <span className="pwa-li-t" data-wait>{n} voor jou</span> : null}
								<Icon name="go" small />
							</button>
						);
					})}
				</div>
			) : null}

			{active.length > 0 ? (
				<>
					<h2 className="pwa-h2">Gebruik</h2>
					<button className="pwa-gr" onClick={nav.openUsage} style={{ display: "block", width: "calc(100% - 32px)" }} type="button">
						{active.map((account) => {
							const use = highestUse(account);
							return (
								<span className="pwa-li" data-plain key={account.id}>
									<span className="pwa-li-x">
										{accountName(account, (accounts.data ?? []).filter((other) => other.provider === account.provider).indexOf(account), (accounts.data ?? []).filter((other) => other.provider === account.provider).length)}
										<span aria-hidden="true" className="pwa-bar" style={{ display: "block" }}>
											<i data-hot={(use ?? 0) >= 85 || undefined} style={{ width: `${use ?? 0}%` }} />
										</span>
									</span>
									<time>{use === undefined ? "–" : `${use}%`}</time>
								</span>
							);
						})}
					</button>
				</>
			) : null}

			<h2 className="pwa-h2">Meldingen</h2>
			<div className="pwa-gr">
				<button className="pwa-li" data-plain onClick={() => nav.openSheet({ kind: "notifications" })} type="button">
					<span className="pwa-li-x">
						Meldingen
						<small>Je telefoon meldt wat op je wacht</small>
					</span>
					{pushState ? <span className="pwa-li-t">{pushState === "on" ? "Aan" : "Uit"}</span> : null}
					<Icon name="go" small />
				</button>
			</div>

			<h2 className="pwa-h2">Verbinding</h2>
			<div className="pwa-gr">
				<button className="pwa-li" data-plain onClick={() => nav.openSheet({ kind: "connection" })} type="button">
					<i className="pwa-dot" data-r={online === false || undefined} />
					<span className="pwa-li-x">
						{online === false ? "Je pc is niet bereikbaar" : "Verbonden met je pc"}
						<small>Tik voor uitloggen en meer</small>
					</span>
				</button>
			</div>
			<p className="pwa-list-pad pwa-small">Instellingen en de terminal vind je op je pc.</p>
		</>
	);
}
