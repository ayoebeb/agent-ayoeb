import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { describeError } from "./api";
import { useAppSession } from "./session-context";
import { showToast } from "./toast";
import { useVoorJou } from "./use-voor-jou";
import { disablePush, enablePush, normalizeQuiet, readPushState, readQuiet, saveQuiet, sendTestPush, setIconBadge, syncPush, testOutcomeNote, type PushState, type QuietHours } from "./web-push";

const STATE_KEY = ["push-state"] as const;

/** Whether notifications are on, off or impossible on this phone. Unknown (undefined) for a moment at the start. */
export function usePushState(): PushState | undefined {
	return useQuery({ queryKey: STATE_KEY, queryFn: readPushState, retry: false }).data;
}

/**
 * Everything the notification screens do: switch on and off, the test message,
 * the quiet hours. Turning it on asks for permission, so `enable` must be called
 * straight from a tap, before anything is awaited.
 */
export function usePush() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const state = usePushState();
	const { model } = useVoorJou();
	const [busy, setBusy] = useState(false);
	const [quiet, setQuiet] = useState<QuietHours>(() => readQuiet());
	const count = useRef(model.waits.length);
	count.current = model.waits.length;
	const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: STATE_KEY }), [queryClient]);

	const enable = useCallback(async (): Promise<boolean> => {
		setBusy(true);
		try {
			await enablePush(api, quiet);
			// The icon shows the number at once, not only when the count next changes.
			setIconBadge(count.current);
			return true;
		} catch (error) {
			showToast(describeError(error), { tone: "error" });
			return false;
		} finally {
			await refresh();
			setBusy(false);
		}
	}, [api, quiet, refresh]);

	const disable = useCallback(async () => {
		setBusy(true);
		try {
			await disablePush(api);
			setIconBadge(0);
		} catch (error) {
			showToast(describeError(error), { tone: "error" });
		} finally {
			await refresh();
			setBusy(false);
		}
	}, [api, refresh]);

	const test = useCallback(async () => {
		setBusy(true);
		try {
			const outcome = await sendTestPush(api, quiet);
			showToast(testOutcomeNote(outcome));
		} catch (error) {
			showToast(describeError(error), { tone: "error" });
		} finally {
			await refresh();
			setBusy(false);
		}
	}, [api, quiet, refresh]);

	const changeQuiet = useCallback(
		(next: QuietHours) => {
			setQuiet(next);
			// Both times, or neither: half of a range stays on the screen but is not saved or sent.
			if ((next.from === "") !== (next.to === "")) return;
			const usable = normalizeQuiet(next);
			saveQuiet(usable);
			void syncPush(api, usable).catch((error: unknown) => showToast(describeError(error), { tone: "error" }));
		},
		[api],
	);

	return { state, busy, quiet, enable, disable, test, changeQuiet };
}

// The invitation on Voor jou is asked once: either answer hides it for good.
const INVITE_KEY = "ayo-notify-invite";

export function inviteAnswered(storage: Pick<Storage, "getItem"> = localStorage): boolean {
	try {
		return storage.getItem(INVITE_KEY) !== null;
	} catch {
		return true;
	}
}

export function answerInvite(answer: "yes" | "no", storage: Pick<Storage, "setItem"> = localStorage): void {
	try {
		storage.setItem(INVITE_KEY, answer);
	} catch {
		// Private mode: it is asked again next time, which is better than never.
	}
}
