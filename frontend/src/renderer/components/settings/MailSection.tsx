import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { checkMailClient, mailSignInStatus, useMail, useMailActions, type MailProblem } from "../../hooks/useMail";
import { apiErrorMessage } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { formatRelativeTime } from "../../lib/usage-format";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/** The Google pages of the one-time setup, one per step. */
export const MAIL_SETUP_STEPS = [
	{ key: "project", url: "https://console.cloud.google.com/projectcreate" },
	{ key: "api", url: "https://console.cloud.google.com/apis/library/gmail.googleapis.com" },
	{ key: "consent", url: "https://console.cloud.google.com/auth/overview" },
	{ key: "publish", url: "https://console.cloud.google.com/auth/audience" },
	{ key: "client", url: "https://console.cloud.google.com/auth/clients/create" },
] as const;

const CHECK_AFTER_MS = 400;
const CHECKED_TICK_MS = 30_000;
/** Under this long ago counts as "just now": the mailbox is read every two minutes. */
const JUST_CHECKED_SECONDS = 90;

/** When the mailbox was last read, in words ("Just checked", "5 minutes ago"). */
export function CheckedAt({ at }: { at: string }) {
	const { t, i18n } = useTranslation();
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const id = window.setInterval(() => setNow(new Date()), CHECKED_TICK_MS);
		return () => window.clearInterval(id);
	}, []);
	const time = new Date(at).getTime();
	// An account that was never read has the zero time.
	if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1)) return <>{t("settings.mail.account.neverChecked")}</>;
	if ((now.getTime() - time) / 1000 < JUST_CHECKED_SECONDS) return <>{t("settings.mail.account.checkedNow")}</>;
	return <>{t("settings.mail.account.checked", { when: formatRelativeTime(at, now, i18n.language) })}</>;
}
const SIGN_IN_POLL_MS = 2000;

/** The pasted values, checked as they are pasted: the daemon says in plain words what is wrong. */
function ClientForm() {
	const { t } = useTranslation();
	const { saveClient } = useMailActions();
	const [id, setId] = useState("");
	const [secret, setSecret] = useState("");
	const [problems, setProblems] = useState<MailProblem[]>([]);
	const [clean, setClean] = useState(false);
	const run = useRef(0);

	useEffect(() => {
		if (id.trim() === "" && secret.trim() === "") {
			setProblems([]);
			setClean(false);
			return;
		}
		const mine = ++run.current;
		const timer = setTimeout(() => {
			checkMailClient(id, secret)
				.then((found) => {
					if (mine !== run.current) return;
					// A field the owner has not reached yet is not an error; the button just waits.
					setProblems(
						found.filter(
							(p) => !((p.field === "client_id" && id.trim() === "") || (p.field === "client_secret" && secret.trim() === "")),
						),
					);
					setClean(found.length === 0);
				})
				.catch(() => {
					if (mine === run.current) setClean(false);
				});
		}, CHECK_AFTER_MS);
		return () => clearTimeout(timer);
	}, [id, secret]);

	const looksRight = clean;
	const fileGiven = id.trim().startsWith("{");
	return (
		<>
			<SettingsRow label={t("settings.mail.client.id")} description={t("settings.mail.client.idHint")}>
				<Input
					aria-label={t("settings.mail.client.id")}
					className="w-72"
					value={id}
					autoComplete="off"
					spellCheck={false}
					onChange={(event) => setId(event.target.value)}
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.mail.client.secret")} description={fileGiven ? t("settings.mail.client.secretInFile") : undefined}>
				<Input
					aria-label={t("settings.mail.client.secret")}
					className="w-72"
					type="password"
					value={secret}
					autoComplete="off"
					spellCheck={false}
					disabled={fileGiven}
					onChange={(event) => setSecret(event.target.value)}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.mail.client.check")}
				description={
					problems.length > 0 ? (
						<span role="alert" className="text-error">
							{problems.map((p) => p.text).join(" ")}
						</span>
					) : saveClient.error ? (
						<span role="alert" className="text-error">{apiErrorMessage(saveClient.error)}</span>
					) : looksRight ? (
						t("settings.mail.client.looksRight")
					) : (
						t("settings.mail.client.waiting")
					)
				}
			>
				<Button
					type="button"
					variant="secondary"
					disabled={!looksRight || saveClient.isPending}
					onClick={() => saveClient.mutate({ clientId: id, clientSecret: secret })}
				>
					{saveClient.isPending ? t("settings.mail.client.saving") : t("settings.mail.client.save")}
				</Button>
			</SettingsRow>
		</>
	);
}

/** One sign-in: opens Google in the browser and waits for the answer the daemon receives. */
function SignInRow({ hasAccounts }: { hasAccounts: boolean }) {
	const { t } = useTranslation();
	const { startSignIn, refresh } = useMailActions();
	const [waitingFor, setWaitingFor] = useState<string | null>(null);
	const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

	useEffect(() => {
		if (!waitingFor) return;
		let stopped = false;
		const timer = setInterval(() => {
			mailSignInStatus(waitingFor)
				.then((status) => {
					if (stopped || status.state === "waiting") return;
					setWaitingFor(null);
					setResult({
						ok: status.state === "done",
						text: status.state === "done" ? t("settings.mail.signIn.done", { email: status.email ?? "" }) : (status.message ?? t("settings.mail.signIn.failed")),
					});
					void refresh();
				})
				.catch(() => {
					if (stopped) return;
					setWaitingFor(null);
					setResult({ ok: false, text: t("settings.mail.signIn.lost") });
				});
		}, SIGN_IN_POLL_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}, [waitingFor, refresh, t]);

	const begin = async () => {
		setResult(null);
		try {
			const started = await startSignIn.mutateAsync();
			setWaitingFor(started.id);
			await aoBridge.app.openExternal(started.url);
		} catch {
			setWaitingFor(null);
		}
	};

	return (
		<SettingsRow
			label={hasAccounts ? t("settings.mail.signIn.another") : t("settings.mail.signIn.label")}
			description={
				startSignIn.error ? (
					<span role="alert" className="text-error">{apiErrorMessage(startSignIn.error)}</span>
				) : waitingFor ? (
					t("settings.mail.signIn.waiting")
				) : result ? (
					<span role={result.ok ? "status" : "alert"} className={result.ok ? undefined : "text-error"}>{result.text}</span>
				) : (
					t("settings.mail.signIn.description")
				)
			}
		>
			<Button type="button" variant="secondary" disabled={startSignIn.isPending || waitingFor !== null} onClick={() => void begin()}>
				{t("settings.mail.signIn.button")}
			</Button>
		</SettingsRow>
	);
}

/**
 * Reading the owner's mail, read-only: a one-time setup with the owner's own Google
 * project (numbered steps, one action each), the mailboxes that are connected, the
 * sender-name choice, and one button that switches mail off and deletes all of it.
 * Works with the assistant switched off. Hidden on a daemon that predates it.
 */
export function MailSection() {
	const { t } = useTranslation();
	const { data } = useMail();
	const { setNotifySender, setUnderstandMail, removeAccount, wipe } = useMailActions();
	const [confirmingWipe, setConfirmingWipe] = useState(false);
	if (!data) return null;

	const busy = setNotifySender.isPending || setUnderstandMail.isPending || removeAccount.isPending || wipe.isPending;
	const failure = [setNotifySender, setUnderstandMail, removeAccount, wipe].find((m) => m.error)?.error;

	return (
		<SettingsSection title={t("settings.mail.section")} grouped>
			<SettingsRow
				label={t("settings.mail.intro.label")}
				description={
					failure ? <span role="alert" className="text-error">{apiErrorMessage(failure)}</span> : t("settings.mail.intro.description")
				}
			/>
			{!data.secureStorage ? (
				<SettingsRow label={t("settings.mail.noStorage.label")} description={<span role="alert" className="text-error">{t("settings.mail.noStorage.description")}</span>} />
			) : null}
			{data.secureStorage && !data.clientConfigured ? (
				<>
					{MAIL_SETUP_STEPS.map((step, index) => (
						<SettingsRow
							key={step.key}
							label={t("settings.mail.step.number", { number: index + 1, title: t(`settings.mail.step.${step.key}.title`) })}
							description={t(`settings.mail.step.${step.key}.description`)}
						>
							<Button type="button" variant="secondary" onClick={() => void aoBridge.app.openExternal(step.url)}>
								{t(`settings.mail.step.${step.key}.action`)}
							</Button>
						</SettingsRow>
					))}
					<SettingsRow
						label={t("settings.mail.step.number", { number: MAIL_SETUP_STEPS.length + 1, title: t("settings.mail.step.paste.title") })}
						description={
							<>
								{t("settings.mail.step.paste.description")}{" "}
								<span className="text-warning">{t("settings.mail.testingWarning")}</span>
							</>
						}
					/>
					<ClientForm />
				</>
			) : null}
			{data.secureStorage && data.clientConfigured ? (
				<>
					{data.accounts.map((account) => (
						<SettingsRow
							key={account.id}
							label={account.email}
							description={
								account.status === "needs_signin" ? (
									<span role="alert" className="text-error">{t("settings.mail.account.needsSignIn")}</span>
								) : (
									<>
										{t("settings.mail.account.ok")} <CheckedAt at={account.checkedAt} />
									</>
								)
							}
						>
							<Button type="button" variant="secondary" disabled={busy} onClick={() => removeAccount.mutate(account.id)}>
								{t("settings.mail.account.remove")}
							</Button>
						</SettingsRow>
					))}
					<SignInRow hasAccounts={data.accounts.length > 0} />
					{data.accounts.some((a) => a.status === "needs_signin") ? (
						<SettingsRow label={t("settings.mail.testingWarning")} />
					) : null}
					<SettingsRow label={t("settings.mail.notifySender.label")} description={t("settings.mail.notifySender.description")}>
						<Switch
							aria-label={t("settings.mail.notifySender.label")}
							checked={data.notifySender}
							disabled={busy}
							onCheckedChange={(on) => setNotifySender.mutate(on)}
						/>
					</SettingsRow>
					<SettingsRow
						label={t("settings.mail.understand.label")}
						description={data.understandAvailable ? t("settings.mail.understand.description") : t("settings.mail.understand.unavailable")}
					>
						<Switch
							aria-label={t("settings.mail.understand.label")}
							checked={data.understandMail}
							disabled={busy || (!data.understandAvailable && !data.understandMail)}
							onCheckedChange={(on) => setUnderstandMail.mutate(on)}
						/>
					</SettingsRow>
				</>
			) : null}
			{data.clientConfigured || data.accounts.length > 0 ? (
				<SettingsRow label={t("settings.mail.wipe.label")} description={t("settings.mail.wipe.description")}>
					<Button
						type="button"
						variant="secondary"
						disabled={busy}
						onClick={() => {
							if (!confirmingWipe) {
								setConfirmingWipe(true);
								return;
							}
							wipe.mutate();
							setConfirmingWipe(false);
						}}
					>
						{confirmingWipe ? t("settings.mail.wipe.confirm") : t("settings.mail.wipe.button")}
					</Button>
				</SettingsRow>
			) : null}
		</SettingsSection>
	);
}
