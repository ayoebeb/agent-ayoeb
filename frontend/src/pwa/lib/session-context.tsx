import { createContext, useContext } from "react";
import type { Api } from "./api";

/** What every screen of the signed-in app can reach. */
export type AppSession = {
	api: Api;
	/** Forgets the password on this phone and goes back to the sign-in screen. */
	logout: () => void;
};

export const SessionContext = createContext<AppSession | null>(null);

export function useAppSession(): AppSession {
	const value = useContext(SessionContext);
	if (!value) throw new Error("useAppSession must be used inside the signed-in app");
	return value;
}
