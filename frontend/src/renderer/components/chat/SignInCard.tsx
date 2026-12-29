import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Globe } from "@/components/app-icons";
import type { BrowserSignInAnswer, BrowserSignInCard } from "../../../shared/browser-signin";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";

type Props = {
	card: BrowserSignInCard;
	onAnswer: (answer: BrowserSignInAnswer) => Promise<void>;
};

/**
 * Asks the owner to sign in for an agent that met a login page in Ayo's own
 * browser. The password is typed here, goes to Ayo's main process in one call
 * and is cleared from this component the moment it is sent. The agent never
 * sees it.
 */
export function SignInCard({ card, onAnswer }: Props) {
	const { t } = useTranslation();
	const titleId = useId();
	const accountId = useId();
	const passwordId = useId();
	const codeId = useId();
	const firstField = useRef<HTMLInputElement>(null);
	const [account, setAccount] = useState(card.account);
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [shown, setShown] = useState(false);
	const [save, setSave] = useState(card.canSave);
	const [auto, setAuto] = useState(false);
	const [loginId, setLoginId] = useState(card.accounts[0]?.id ?? "");
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);

	// A card that comes back after a wrong password starts empty and asks again.
	useEffect(() => {
		setPassword("");
		setCode("");
		setShown(false);
		setBusy(false);
	}, [card.id, card.error]);
	// Never leave a typed password in memory once the card is gone.
	useEffect(
		() => () => {
			setPassword("");
			setCode("");
		},
		[],
	);
	useEffect(() => {
		firstField.current?.focus({ preventScroll: true });
	}, [card.id, card.kind]);

	const saved = card.kind === "saved";
	const typed = card.kind === "password";
	const wantsCode = card.kind === "code";
	const needsBrowser = card.kind === "browser";
	const canSubmit = !busy && (saved ? Boolean(loginId) : typed ? account.trim() !== "" && password !== "" : wantsCode ? code.trim() !== "" : false);

	async function send(answer: BrowserSignInAnswer, keepOpen = false) {
		setBusy(true);
		setFailed(false);
		try {
			await onAnswer(answer);
			if (keepOpen) setBusy(false);
		} catch {
			setFailed(true);
			setBusy(false);
		}
	}

	function submit() {
		if (!canSubmit) return;
		if (wantsCode) {
			const value = code.trim();
			setCode("");
			void send({ id: card.id, action: "code", code: value });
			return;
		}
		if (saved) {
			void send({ id: card.id, action: "submit", loginId, auto: auto && card.canAuto });
			return;
		}
		const typedPassword = password;
		setPassword("");
		setShown(false);
		void send({
			id: card.id,
			action: "submit",
			account: account.trim(),
			password: typedPassword,
			save: save && card.canSave,
			auto: save && auto && card.canAuto,
		});
	}

	const error =
		failed ? t("browser.signIn.sendFailed")
		: card.error === "wrong_password" ? t("browser.signIn.wrongPassword")
		: card.error === "wrong_code" ? t("browser.signIn.wrongCode")
		: undefined;
	const heading =
		wantsCode ? t("browser.signIn.codeTitle", { host: card.host })
		: needsBrowser ? t("browser.signIn.browserTitle", { host: card.host })
		: t("browser.signIn.title", { host: card.host });
	const line =
		wantsCode ? t("browser.signIn.codeLine")
		: needsBrowser ? t("browser.signIn.browserLine")
		: saved ? t("browser.signIn.savedLine")
		: t("browser.signIn.line");

	return (
		<form
			role="group"
			aria-labelledby={titleId}
			data-testid="sign-in-card"
			className="flex flex-col gap-3 rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface p-3 shadow-sm"
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape" && !busy) {
					event.stopPropagation();
					void send({ id: card.id, action: "decline" });
				}
			}}
		>
			<div className="flex min-w-0 items-start gap-2.5">
				<div className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
					<Globe aria-hidden="true" className="size-4" />
				</div>
				<div className="min-w-0 flex-1">
					<Pressable
						type="button"
						className="block max-w-full truncate text-left text-caption text-muted-foreground hover:text-foreground"
						title={card.origin}
						aria-label={t("browser.signIn.openPage", { host: card.host })}
						onClick={() => void send({ id: card.id, action: "open-browser" }, true)}
					>
						{card.origin}
					</Pressable>
					<h3 id={titleId} className="mt-0.5 break-words text-sm font-medium text-foreground">
						{heading}
					</h3>
					<p className="mt-0.5 text-xs leading-snug text-muted-foreground">{line}</p>
					{card.lookalike ? (
						<p role="note" className="mt-1.5 text-xs leading-snug text-warning">
							{t("browser.signIn.lookalike")}
						</p>
					) : null}
				</div>
			</div>

			{typed ? (
				<div className="flex flex-col gap-2">
					<label className="sr-only" htmlFor={accountId}>{t("browser.signIn.account")}</label>
					<Input
						id={accountId}
						ref={firstField}
						value={account}
						onChange={(event) => setAccount(event.target.value)}
						placeholder={t("browser.signIn.account")}
						autoComplete="off"
						spellCheck={false}
						autoCapitalize="none"
						disabled={busy}
					/>
					<div className="relative">
						<label className="sr-only" htmlFor={passwordId}>{t("browser.signIn.password")}</label>
						<Input
							id={passwordId}
							type={shown ? "text" : "password"}
							value={password}
							onChange={(event) => setPassword(event.target.value)}
							placeholder={t("browser.signIn.password")}
							autoComplete="off"
							spellCheck={false}
							autoCapitalize="none"
							className="pr-10"
							disabled={busy}
							aria-invalid={card.error === "wrong_password" || undefined}
						/>
						<Button
							type="button"
							variant="quiet"
							size="icon-xs"
							className="absolute right-1 top-1/2 -translate-y-1/2"
							aria-label={shown ? t("browser.signIn.hidePassword") : t("browser.signIn.showPassword")}
							aria-pressed={shown}
							onClick={() => setShown((value) => !value)}
							disabled={busy}
						>
							{shown ? <EyeOff aria-hidden="true" className="size-3.5" /> : <Eye aria-hidden="true" className="size-3.5" />}
						</Button>
					</div>
					<CheckRow
						checked={save && card.canSave}
						disabled={!card.canSave || busy}
						onChange={(value) => {
							setSave(value);
							if (!value) setAuto(false);
						}}
						label={t("browser.signIn.save")}
						hint={card.canSave ? undefined : t("browser.signIn.saveUnavailable")}
					/>
					{card.canAuto ? (
						<CheckRow
							checked={auto && save && card.canSave}
							disabled={!save || !card.canSave || busy}
							onChange={setAuto}
							label={t("browser.signIn.auto")}
						/>
					) : null}
				</div>
			) : null}

			{saved ? (
				<div className="flex flex-col gap-2">
					{card.accounts.length > 1 ? (
						<div role="radiogroup" aria-label={t("browser.signIn.chooseAccount")} className="flex flex-col gap-1">
							{card.accounts.map((entry, index) => (
								<label key={entry.id} className="flex min-h-control-form cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-muted">
									<input
										ref={index === 0 ? firstField : undefined}
										type="radio"
										name={`${card.id}-account`}
										className="size-3.5 accent-[var(--primary)]"
										checked={loginId === entry.id}
										onChange={() => setLoginId(entry.id)}
										disabled={busy}
									/>
									<span className="min-w-0 truncate">{entry.account}</span>
								</label>
							))}
						</div>
					) : (
						<p className="truncate text-sm text-foreground">{card.accounts[0]?.account ?? card.account}</p>
					)}
					{card.canAuto ? (
						<CheckRow checked={auto} disabled={busy} onChange={setAuto} label={t("browser.signIn.auto")} />
					) : null}
				</div>
			) : null}

			{wantsCode ? (
				<div className="flex flex-col gap-2">
					<label className="sr-only" htmlFor={codeId}>{t("browser.signIn.code")}</label>
					<Input
						id={codeId}
						ref={firstField}
						value={code}
						onChange={(event) => setCode(event.target.value)}
						placeholder={t("browser.signIn.code")}
						inputMode="numeric"
						autoComplete="one-time-code"
						spellCheck={false}
						disabled={busy}
					/>
				</div>
			) : null}

			{error ? (
				<p role="alert" className="text-xs leading-snug text-destructive">
					{error}
				</p>
			) : null}

			<div className="flex items-center justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={busy}
					onClick={() => void send({ id: card.id, action: "decline" })}
				>
					{t("browser.signIn.notNow")}
				</Button>
				{needsBrowser ? (
					<>
						<Button
							type="button"
							variant="secondary"
							size="sm"
							disabled={busy}
							onClick={() => void send({ id: card.id, action: "open-browser" }, true)}
						>
							{t("browser.signIn.openBrowser")}
						</Button>
						<Button type="button" size="sm" disabled={busy} onClick={() => void send({ id: card.id, action: "done" })}>
							{t("browser.signIn.done")}
						</Button>
					</>
				) : (
					<Button type="submit" size="sm" disabled={!canSubmit}>
						{t("browser.signIn.signIn")}
					</Button>
				)}
			</div>
		</form>
	);
}

function CheckRow({
	checked,
	disabled,
	onChange,
	label,
	hint,
}: {
	checked: boolean;
	disabled?: boolean;
	onChange: (value: boolean) => void;
	label: string;
	hint?: string;
}) {
	const id = useId();
	const hintId = useId();
	return (
		<div className="flex flex-col gap-0.5">
			<div className="flex items-center gap-2">
				<Checkbox
					id={id}
					checked={checked}
					disabled={disabled}
					aria-describedby={hint ? hintId : undefined}
					onCheckedChange={(value) => onChange(value === true)}
				/>
				<label htmlFor={id} className={cn("text-xs text-foreground", disabled && "text-muted-foreground")}>
					{label}
				</label>
			</div>
			{hint ? (
				<p id={hintId} className="pl-6 text-caption text-muted-foreground">
					{hint}
				</p>
			) : null}
		</div>
	);
}

/** One quiet line in the chat: the agent signed in on its own, as the owner allowed. */
export function SignedInLine({ host, onDismiss }: { host: string; onDismiss: () => void }) {
	const { t } = useTranslation();
	return (
		<div role="status" className="flex items-center justify-between gap-2 px-2 text-xs text-muted-foreground" data-testid="sign-in-notice">
			<span className="min-w-0 truncate">{t("browser.signIn.signedIn", { host })}</span>
			<Button type="button" variant="quiet" size="xs" onClick={onDismiss} aria-label={t("browser.signIn.dismiss")}>
				{t("browser.signIn.dismiss")}
			</Button>
		</div>
	);
}
