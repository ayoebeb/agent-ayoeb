import { createContext, useContext } from "react";

/** Whether the tab this screen sits in is the one on show. Hidden tabs are kept alive, but stop asking the PC for news. */
export const TabActiveContext = createContext(true);

export function useTabActive(): boolean {
	return useContext(TabActiveContext);
}

/** A poll interval that pauses while the screen is hidden behind another tab. */
export function useLiveInterval(ms: number): number | false {
	return useTabActive() ? ms : false;
}
