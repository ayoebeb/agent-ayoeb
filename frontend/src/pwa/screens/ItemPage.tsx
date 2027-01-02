import { useContext, useEffect } from "react";
import { Page } from "../components/Page";
import { categoryLabel, autoLabel } from "../lib/labels";
import { PageContext } from "../lib/nav";
import { useReportViewing } from "../lib/use-notifications";
import { useVoorJou } from "../lib/use-voor-jou";
import { Uitleg } from "../components/Uitleg";
import { CardOf } from "./VoorJou";

/** Eén kaart op een eigen scherm, bijvoorbeeld een rij uit "Daarna". Is de kaart beantwoord, dan sluit het scherm zelf. */
export function ItemPage({ itemKey }: { itemKey: string }) {
	const slot = useContext(PageContext);
	const { find, hidden, now, stand } = useVoorJou();
	const wait = find(itemKey);
	const gone = !wait || hidden.has(itemKey);
	const loaded = stand.isSuccess;
	useEffect(() => {
		if (gone && loaded) slot?.close();
	}, [gone, loaded, slot]);
	useReportViewing(
		wait && !gone
			? wait.type === "item"
				? { kind: "item", projectId: wait.item.projectId, id: wait.item.id }
				: { kind: wait.auto.kind, projectId: wait.auto.projectId, id: wait.auto.key }
			: undefined,
	);
	const title = wait ? (wait.type === "item" ? categoryLabel(wait.item) : autoLabel(wait.auto)) : "";
	return (
		<Page label={title || "Kaart"} title={title}>
			{wait ? <CardOf now={now} wait={wait} /> : null}
			{wait?.type === "item" && wait.item.sessionId !== "system" ? <Uitleg item={wait.item} /> : null}
		</Page>
	);
}
