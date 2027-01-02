import { createContext, useContext } from "react";
import type { FileRef } from "./files";

export type Tab = "voorjou" | "chats" | "assistent" | "projecten";
export const TABS: readonly Tab[] = ["voorjou", "chats", "assistent", "projecten"];

/** Een scherm dat van rechts over de tabs komt. Ze stapelen: een chat, een bestand daaruit, een andere chat daaruit. */
export type PageSpec = { id: number } & (
	| { kind: "chat"; sessionId: string; title?: string; projectId?: string }
	| { kind: "project"; projectId: string }
	| { kind: "item"; key: string }
	| { kind: "usage" }
	| { kind: "deck" }
	| { kind: "file"; file: FileRef; title?: string }
);

/** Een blad van onder. */
export type SheetSpec = { kind: "new-task"; projectId?: string } | { kind: "connection" } | { kind: "notifications" } | { kind: "assistant" } | { kind: "local-page"; url: string };

export type Nav = {
	tab: Tab;
	setTab: (tab: Tab) => void;
	openChat: (sessionId: string, title?: string, projectId?: string) => void;
	/** De chat van je assistent is het tabblad Assistent: dit sluit wat er bovenop ligt en gaat erheen. */
	openAssistant: () => void;
	openProject: (projectId: string) => void;
	openItem: (key: string) => void;
	openUsage: () => void;
	/** Doorlopen: de kaarten die wachten, één voor één. */
	openDeck: () => void;
	openFile: (file: FileRef, title?: string) => void;
	openSheet: (sheet: SheetSpec) => void;
	/** Sluit het bovenste scherm met zijn eigen animatie. */
	back: () => void;
};

export const NavContext = createContext<Nav | null>(null);

export function useNav(): Nav {
	const value = useContext(NavContext);
	if (!value) throw new Error("useNav moet binnen de app worden gebruikt");
	return value;
}

/** Wat een scherm van zijn plek in de stapel weet. */
export type PageSlot = {
	id: number;
	/** Er ligt een scherm bovenop: dit scherm is dan inert. */
	covered: boolean;
	underOf: () => HTMLElement | null;
	remove: () => void;
	/** Sluit precies dit scherm met zijn animatie, ook als er iets bovenop ligt. */
	close: () => void;
	register: (close: (() => void) | undefined, el: HTMLElement | null) => void;
};

export const PageContext = createContext<PageSlot | null>(null);
