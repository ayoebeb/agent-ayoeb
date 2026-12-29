// IPC for the sign-in card and the saved logins list. Only Ayo's own window may
// call it. There is no daemon route and no CLI command for any of this: an
// agent or a web page has no way to answer a card, open the saved list or turn
// "sign in by itself" on.
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import type {
	BrowserSavedLoginChange,
	BrowserSignInAnswer,
	BrowserSignInStorageStatus,
} from "../shared/browser-signin";
import type { BrowserLoginStore } from "./browser-login-store";
import type { BrowserSignIn } from "./browser-signin";

type SenderEvent = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;

/**
 * Whether a call comes from Ayo's own shell window: the shell's own web
 * contents, its top frame (not an embedded frame) and the app's own origin.
 * A page in the Browser panel is another web contents and never passes.
 */
export function isOwnerSender(
	event: SenderEvent,
	shell: Pick<WebContents, "id" | "mainFrame"> | null | undefined,
	rendererOrigin: string,
): boolean {
	if (!shell || event.sender?.id !== shell.id) return false;
	const frame = event.senderFrame;
	if (!frame || frame !== shell.mainFrame) return false;
	try {
		return new URL(frame.url).origin === rendererOrigin;
	} catch {
		return false;
	}
}

export type BrowserSignInIpcDeps = {
	ipcMain: Pick<IpcMain, "handle">;
	getShell: () => Pick<WebContents, "id" | "mainFrame"> | null | undefined;
	rendererOrigin: string;
	signIn: BrowserSignIn;
	store: BrowserLoginStore;
};

const ID = /^[A-Za-z0-9-]{1,64}$/;

function text(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value.length <= max ? value : undefined;
}

/** Narrows an answer from the renderer. Anything unexpected is dropped, not guessed at. */
export function parseSignInAnswer(input: unknown): BrowserSignInAnswer | null {
	if (!input || typeof input !== "object") return null;
	const value = input as Record<string, unknown>;
	const id = typeof value.id === "string" && ID.test(value.id) ? value.id : undefined;
	if (!id) return null;
	switch (value.action) {
		case "submit": {
			const account = text(value.account, 256);
			const password = text(value.password, 1024);
			const loginId = typeof value.loginId === "string" && ID.test(value.loginId) ? value.loginId : undefined;
			if (value.loginId !== undefined && !loginId) return null;
			return {
				id,
				action: "submit",
				...(loginId ? { loginId } : {}),
				...(account !== undefined ? { account } : {}),
				...(password !== undefined ? { password } : {}),
				save: value.save === true,
				auto: value.auto === true,
			};
		}
		case "code": {
			const code = text(value.code, 64);
			return code ? { id, action: "code", code } : null;
		}
		case "code-allow":
				return { id, action: "code-allow", always: value.always === true };
			case "qr-phone": {
				// The number only goes into the page's own field; it is checked again in the main process.
				const phone = text(value.phone, 32);
				return phone ? { id, action: "qr-phone", phone } : null;
			}
			case "decline":
			case "done":
			case "code-self":
			case "open-browser":
			case "use-qr":
			case "use-password":
			case "qr-refresh":
			case "qr-use-code":
			case "qr-scan":
			case "choose-profile":
				return { id, action: value.action };
		default:
			return null;
	}
}

export function registerBrowserSignInIpc(deps: BrowserSignInIpcDeps): void {
	const guard = (event: IpcMainInvokeEvent): void => {
		if (!isOwnerSender(event, deps.getShell(), deps.rendererOrigin)) throw new Error("Not allowed.");
	};
	const handle = <T>(channel: string, run: (event: IpcMainInvokeEvent, input: unknown) => T): void => {
		deps.ipcMain.handle(channel, (event, input: unknown) => {
			guard(event);
			return run(event, input);
		});
	};

	handle("browser:signin:state", () => deps.signIn.state());
	handle("browser:signin:answer", async (_event, input) => {
		const answer = parseSignInAnswer(input);
		// false only when the answer came too soon or Ayo was not in front: the card asks to try again.
		const accepted = answer ? (await deps.signIn.answer(answer)) !== false : true;
		// The answer, and the password in it, is gone once the call returns.
		return { accepted, state: deps.signIn.state() };
	});
	handle("browser:signin:dismissNotice", (_event, id) => {
		if (typeof id === "string" && ID.test(id)) deps.signIn.dismissNotice(id);
	});
	handle("browser:signin:logins:list", (): BrowserSignInStorageStatus => ({ protected: deps.store.available(), logins: deps.store.list(), codePermissions: deps.store.listCodeEmail() }));
	handle("browser:signin:codePermissions:remove", (_event, input) => {
		const value = (input ?? {}) as Record<string, unknown>;
		if (typeof value.origin !== "string" || value.origin.length > 300) throw new Error("Unknown permission.");
		if (typeof value.projectId !== "string" || !value.projectId || value.projectId.length > 200) throw new Error("Unknown permission.");
		deps.store.removeCodeEmail(value.origin, value.projectId);
		return { protected: deps.store.available(), logins: deps.store.list(), codePermissions: deps.store.listCodeEmail() } satisfies BrowserSignInStorageStatus;
	});
	handle("browser:signin:logins:update", (_event, input) => {
		const value = (input ?? {}) as Record<string, unknown>;
		if (typeof value.id !== "string" || !ID.test(value.id)) throw new Error("Unknown login.");
		const change: BrowserSavedLoginChange = {
			id: value.id,
			...(typeof value.account === "string" ? { account: value.account } : {}),
			...(typeof value.password === "string" ? { password: value.password } : {}),
			...(Array.isArray(value.removeAutoProjectIds)
				? { removeAutoProjectIds: value.removeAutoProjectIds.filter((id): id is string => typeof id === "string").slice(0, 200) }
				: {}),
		};
		deps.store.update(change);
		return { protected: deps.store.available(), logins: deps.store.list(), codePermissions: deps.store.listCodeEmail() } satisfies BrowserSignInStorageStatus;
	});
	handle("browser:signin:logins:remove", (_event, id) => {
		if (typeof id !== "string" || !ID.test(id)) throw new Error("Unknown login.");
		deps.store.remove(id);
		return { protected: deps.store.available(), logins: deps.store.list(), codePermissions: deps.store.listCodeEmail() } satisfies BrowserSignInStorageStatus;
	});
	handle("browser:signin:forgetProject", (_event, projectId) => {
		if (typeof projectId !== "string" || !projectId || projectId.length > 200) return;
		deps.signIn.forgetProject(projectId);
	});
}
