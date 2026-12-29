// Connects the sign-in coordinator to a real Electron tab.
import type { WebContents } from "electron";
import type { SignInContents, SignInFrame } from "./browser-signin";

type NavigationDetails = { isMainFrame?: boolean; isSameDocument?: boolean };

/** The origin a frame really has. A sandboxed or opaque frame is reported with no address, so it is never typed into. */
function trustedFrameUrl(frame: { url: string; origin?: string }): string {
	if (typeof frame.origin === "string") {
		try {
			if (frame.origin === "null" || new URL(frame.url).origin !== frame.origin) return "";
		} catch {
			return "";
		}
	}
	return frame.url;
}

export function signInContentsFrom(contents: WebContents): SignInContents {
	return {
		id: contents.id,
		isDestroyed: () => contents.isDestroyed(),
		getURL: () => (contents.isDestroyed() ? "" : contents.getURL()),
		isLoading: () => !contents.isDestroyed() && contents.isLoading(),
		frames: (): SignInFrame[] => {
			if (contents.isDestroyed()) return [];
			const top = contents.mainFrame;
			return top.framesInSubtree
				.filter((frame) => !frame.detached)
				.map((frame) => ({
					url: trustedFrameUrl(frame as unknown as { url: string; origin?: string }),
					isTop: frame === top,
					executeJavaScript: (code: string) => frame.executeJavaScript(code),
				}));
		},
		insertText: (text) => contents.insertText(text),
		pressEnter: () => {
			if (contents.isDestroyed()) return;
			contents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
			contents.sendInputEvent({ type: "char", keyCode: "\r" });
			contents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
		},
		reloadFresh: () => {
			if (contents.isDestroyed()) return;
			void contents.loadURL(contents.getURL()).catch(() => undefined);
		},
		onNavigation: (listener) => {
			const started = (details: NavigationDetails) => {
				if (details?.isMainFrame && !details.isSameDocument) listener();
			};
			const inPage = (_event: unknown, _url: string, isMainFrame: boolean) => {
				if (isMainFrame) listener();
			};
			contents.on("did-start-navigation", started as never);
			contents.on("did-navigate-in-page", inPage as never);
			return () => {
				if (contents.isDestroyed()) return;
				contents.off("did-start-navigation", started as never);
				contents.off("did-navigate-in-page", inPage as never);
			};
		},
		onDestroyed: (listener) => {
			contents.once("destroyed", listener);
			return () => {
				if (!contents.isDestroyed()) contents.off("destroyed", listener);
			};
		},
		// A small JPEG of what the page shows now, for a line in the chat. Main process only.
		capture: async () => {
			if (contents.isDestroyed()) return null;
			const image = await contents.capturePage();
			if (image.isEmpty()) return null;
			const size = image.getSize();
			const small = size.width > 360 ? image.resize({ width: 360 }) : image;
			return { title: contents.getTitle(), image: `data:image/jpeg;base64,${small.toJPEG(70).toString("base64")}` };
		},
	};
}
