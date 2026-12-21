import { safeStorage } from "electron";

/** Whether safeStorage protects what it encrypts (not Linux's basic_text backend). */
export function protectedStorageAvailable(): boolean {
	if (!safeStorage.isEncryptionAvailable()) return false;
	if (process.platform !== "linux") return true;
	const backend = safeStorage.getSelectedStorageBackend();
	return backend !== "basic_text" && backend !== "unknown";
}
