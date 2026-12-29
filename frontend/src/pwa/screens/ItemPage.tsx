import { useContext, useEffect } from "react";
import { Page } from "../components/Page";
import { categoryLabel, autoLabel } from "../lib/labels";
import { PageContext } from "../lib/nav";
import { useVoorJou } from "../lib/use-voor-jou";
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
	const title = wait ? (wait.type === "item" ? categoryLabel(wait.item) : autoLabel(wait.auto)) : "";
	return (
		<Page label={title || "Kaart"} title={title}>
			{wait ? <CardOf now={now} wait={wait} /> : null}
		</Page>
	);
}
