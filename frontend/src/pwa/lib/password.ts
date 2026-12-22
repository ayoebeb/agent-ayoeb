// The connection password is typed once and kept in this browser's own storage
// on the phone. It never leaves the phone except as the Bearer token to the PC
// the page came from.

const KEY = "ao.pwa.password";

export function readPassword(storage: Pick<Storage, "getItem"> = window.localStorage): string {
	try {
		return storage.getItem(KEY) ?? "";
	} catch {
		return "";
	}
}

export function savePassword(password: string, storage: Pick<Storage, "setItem"> = window.localStorage): boolean {
	try {
		storage.setItem(KEY, password);
		return true;
	} catch {
		return false;
	}
}

export function forgetPassword(storage: Pick<Storage, "removeItem"> = window.localStorage): void {
	try {
		storage.removeItem(KEY);
	} catch {
		// Nothing stored, nothing to forget.
	}
}
