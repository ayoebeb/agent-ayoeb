import { useMemo } from "react";
import { standItemKey } from "../../renderer/lib/stand-model";
import { useStandBoard } from "./autopilot";
import { useNow } from "./queries";
import { useHiddenKeys } from "./undo-send";
import { buildVoorJou, type VoorJou, type Wait } from "./voor-jou";

const NONE: ReadonlySet<string> = new Set();

/** Het eerste scherm uit de Stand: wat er nu te zien is, en alles (ook wat even weg is) om een kaart terug te vinden. */
export function useVoorJou() {
	const board = useStandBoard();
	const now = useNow();
	const hidden = useHiddenKeys();
	const everything = useMemo(() => buildVoorJou({ data: board.data, now, hidden: NONE }), [board.data, now]);
	const shown = useMemo(() => buildVoorJou({ data: board.data, now, hidden }), [board.data, now, hidden]);
	const find = useMemo(() => {
		const all: Wait[] = [
			...everything.waits,
			...everything.later.map((item): Wait => ({ type: "item", key: standItemKey(item), item })),
			...everything.info.map((item): Wait => ({ type: "item", key: standItemKey(item), item })),
			...everything.others,
		];
		const byKey = new Map(all.map((wait) => [wait.key, wait]));
		return (key: string) => byKey.get(key);
	}, [everything]);
	return { ...board, now, hidden, model: shown as VoorJou, find };
}
