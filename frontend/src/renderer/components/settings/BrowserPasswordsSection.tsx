import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Trash2, X } from "@/components/app-icons";
import type { BrowserSavedLogin } from "../../../shared/browser-signin";
import { useBrowserSavedLogins } from "../../hooks/useBrowserSavedLogins";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection } from "./SettingsSection";

/**
 * Logins Ayo remembers for the agent's sign-in card. A saved password can be
 * replaced (write-only) or deleted; there is no way to show it. "Signs in by
 * itself" is switched on in the card and can only be switched off here.
 */
export function BrowserPasswordsSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { status, loaded, error, update, remove, removeCodePermission } = useBrowserSavedLogins();
	return (
		<SettingsSection title={t("settings.browserPasswords")} sectionId="browser-passwords" titleHidden={titleHidden} grouped>
			{!status.protected && loaded ? (
				<p className="settings-row-bar text-xs text-settings-muted">{t("settings.browserPasswords.unprotected")}</p>
			) : null}
			{loaded && status.logins.length === 0 && status.codePermissions.length === 0 ? (
				<p className="settings-row-bar text-sm text-settings-muted">{t("settings.browserPasswords.empty")}</p>
			) : null}
			{status.logins.map((login) => (
				<LoginRow
					key={login.id}
					login={login}
					onChange={(change) => update({ id: login.id, ...change })}
					onRemove={() => remove(login.id)}
				/>
			))}
			{status.codePermissions.length > 0 ? (
				<div className="settings-content-row min-w-0 py-2.5" data-testid="browser-code-permissions">
					<p className="text-xs font-medium text-foreground">{t("settings.browserPasswords.codeEmail")}</p>
					<ul className="mt-1.5 flex flex-col gap-1">
						{status.codePermissions.map((permission) => (
							<li key={`${permission.projectId}:${permission.origin}`} className="flex min-w-0 items-center gap-2">
								<div className="min-w-0 flex-1">
									<p className="truncate text-xs text-foreground" title={permission.origin}>
										{permission.host}
									</p>
									<p className="truncate text-caption text-muted-foreground">{permission.projectName ?? permission.projectId}</p>
									{permission.lookalike ? <p className="text-caption text-warning">{t("browser.signIn.lookalike")}</p> : null}
								</div>
								<Button
									size="icon-sm"
									type="button"
									variant="destructive-ghost"
									aria-label={t("settings.browserPasswords.codeEmailRemove", {
										host: permission.host,
										project: permission.projectName ?? permission.projectId,
									})}
									onClick={() => void removeCodePermission(permission.origin, permission.projectId)}
								>
									<Trash2 aria-hidden="true" className="size-3.5" />
								</Button>
							</li>
						))}
					</ul>
				</div>
			) : null}
			{error ? (
				<p role="alert" className="settings-row-bar text-xs text-error">
					{t("settings.browserPasswords.failed")}
				</p>
			) : null}
		</SettingsSection>
	);
}

function LoginRow({
	login,
	onChange,
	onRemove,
}: {
	login: BrowserSavedLogin;
	onChange: (change: { account?: string; password?: string; removeAutoProjectIds?: string[] }) => Promise<boolean>;
	onRemove: () => Promise<boolean>;
}) {
	const { t } = useTranslation();
	const accountId = useId();
	const passwordId = useId();
	const [editing, setEditing] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [account, setAccount] = useState(login.account);
	const [password, setPassword] = useState("");

	async function save() {
		const change: { account?: string; password?: string } = {};
		if (account.trim() && account.trim() !== login.account) change.account = account.trim();
		if (password) change.password = password;
		setPassword("");
		if (Object.keys(change).length > 0 && !(await onChange(change))) return;
		setEditing(false);
	}

	return (
		<div className="settings-content-row min-w-0 py-2.5" data-testid="browser-saved-login">
			<div className="flex min-w-0 items-center gap-2">
				<div className="min-w-0 flex-1">
					<p className="truncate text-xs font-medium text-foreground" title={login.origin}>
						{login.host}
					</p>
					<p className="mt-0.5 truncate text-caption text-muted-foreground">{login.account}</p>
					{login.lookalike ? <p className="mt-0.5 text-caption text-warning">{t("browser.signIn.lookalike")}</p> : null}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{confirming ? (
						<>
							<span className="pr-1 text-caption text-muted-foreground">{t("settings.browserPasswords.confirmDelete")}</span>
							<Button size="sm" type="button" variant="destructive" onClick={() => void onRemove()}>
								{t("settings.browserPasswords.delete")}
							</Button>
							<Button size="sm" type="button" variant="ghost" onClick={() => setConfirming(false)}>
								{t("browser.signIn.notNow")}
							</Button>
						</>
					) : (
						<>
							<Button
								size="sm"
								type="button"
								variant="quiet"
								aria-expanded={editing}
								onClick={() => {
									setAccount(login.account);
									setPassword("");
									setEditing((value) => !value);
								}}
							>
								{t("settings.browserPasswords.change")}
							</Button>
							<Button
								size="icon-sm"
								type="button"
								variant="destructive-ghost"
								aria-label={t("settings.browserPasswords.deleteLogin", { host: login.host, account: login.account })}
								onClick={() => setConfirming(true)}
							>
								<Trash2 aria-hidden="true" className="size-3.5" />
							</Button>
						</>
					)}
				</div>
			</div>

			{login.autoProjects.length > 0 ? (
				<div className="mt-2 flex flex-col gap-1">
					<p className="text-caption text-muted-foreground">{t("settings.browserPasswords.autoIn")}</p>
					<ul className="flex flex-wrap gap-1.5">
						{login.autoProjects.map((project) => (
							<li key={project.id} className="inline-flex items-center gap-1 rounded-md bg-muted py-0.5 pl-2 pr-0.5 text-caption text-foreground">
								<span className="max-w-48 truncate">{project.name ?? project.id}</span>
								<Button
									size="icon-xs"
									type="button"
									variant="quiet"
									aria-label={t("settings.browserPasswords.autoOff", { project: project.name ?? project.id, host: login.host })}
									onClick={() => void onChange({ removeAutoProjectIds: [project.id] })}
								>
									<X aria-hidden="true" className="size-3" />
								</Button>
							</li>
						))}
					</ul>
				</div>
			) : null}

			{editing ? (
				<form
					className="mt-2 flex flex-col gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						void save();
					}}
				>
					<label className="sr-only" htmlFor={accountId}>{t("browser.signIn.account")}</label>
					<Input id={accountId} value={account} onChange={(event) => setAccount(event.target.value)} autoComplete="off" spellCheck={false} />
					<label className="sr-only" htmlFor={passwordId}>{t("settings.browserPasswords.newPassword")}</label>
					<Input
						id={passwordId}
						type="password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						placeholder={t("settings.browserPasswords.newPassword")}
						autoComplete="new-password"
						spellCheck={false}
					/>
					<div className="flex justify-end gap-2">
						<Button size="sm" type="button" variant="ghost" onClick={() => { setPassword(""); setEditing(false); }}>
							{t("browser.signIn.notNow")}
						</Button>
						<Button size="sm" type="submit">{t("settings.browserPasswords.save")}</Button>
					</div>
				</form>
			) : null}
		</div>
	);
}
