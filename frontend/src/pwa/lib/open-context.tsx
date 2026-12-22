import { createContext, useContext } from "react";
import type { FileRef } from "./files";

/** How the app acts on a link. The shell provides it, so a chat, a Stand card and a file all open things the same way. */
export type Opener = {
	/** Taps on `href` from `sessionId`'s chat (or a Stand card of that session). `lookup` resolves bare file names. */
	openLink: (href: string, scope?: LinkScope) => void;
	openFile: (ref: FileRef, title?: string) => void;
};

/** Where a link sits: its session, the workspace file list that session has, and the folder a Markdown file lies in. */
export type LinkScope = {
	sessionId?: string;
	/** Resolves a name like `README.md` to a workspace path, when the file list is known. */
	lookup?: (reference: string) => string | undefined;
	/** Where relative image and file paths start: a Markdown file's own folder. */
	baseDir?: string;
	/** Which store the file the text came from is in, so a relative path is looked up there first. */
	source?: FileRef["source"];
};

const noop: Opener = { openLink: () => undefined, openFile: () => undefined };

export const OpenerContext = createContext<Opener>(noop);
export const LinkScopeContext = createContext<LinkScope>({});

export const useOpener = () => useContext(OpenerContext);
export const useLinkScope = () => useContext(LinkScopeContext);
