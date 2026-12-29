import { useCallback, useEffect, useState } from "react";
import type { BrowserSavedLoginChange, BrowserSignInStorageStatus } from "../../shared/browser-signin";
import { aoBridge } from "../lib/bridge";

const EMPTY: BrowserSignInStorageStatus = { protected: false, logins: [], codePermissions: [] };

/** The saved logins for Settings. A saved password can be replaced or deleted here, never read. */
export function useBrowserSavedLogins() {
	const bridge = aoBridge.browser?.signIn;
	const [status, setStatus] = useState<BrowserSignInStorageStatus>(EMPTY);
	const [loaded, setLoaded] = useState(false);
	const [error, setError] = useState(false);

	useEffect(() => {
		if (!bridge) {
			setLoaded(true);
			return undefined;
		}
		let active = true;
		void bridge
			.listLogins()
			.then((next) => {
				if (!active) return;
				setStatus(next);
				setLoaded(true);
			})
			.catch(() => {
				if (!active) return;
				setError(true);
				setLoaded(true);
			});
		return () => {
			active = false;
		};
	}, [bridge]);

	const run = useCallback(async (call: () => Promise<BrowserSignInStorageStatus> | undefined) => {
		setError(false);
		try {
			const next = await call();
			if (next) setStatus(next);
			return true;
		} catch {
			setError(true);
			return false;
		}
	}, []);

	const update = useCallback((change: BrowserSavedLoginChange) => run(() => bridge?.updateLogin(change)), [bridge, run]);
	const remove = useCallback((id: string) => run(() => bridge?.removeLogin(id)), [bridge, run]);
	const removeCodePermission = useCallback(
		(origin: string, projectId: string) => run(() => bridge?.removeCodePermission({ origin, projectId })),
		[bridge, run],
	);

	return { status, loaded, error, update, remove, removeCodePermission };
}
