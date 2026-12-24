import { lazy, memo, Suspense } from "react";

// The Markdown reader is its own file of the app: the lists and the sign-in
// screen load without it, and a message shows as plain text until it arrives.
const loadMarkdown = () => import("./Markdown");
const Markdown = lazy(loadMarkdown);

/** Fetches the reader ahead of the first message, so text never shows plain first and then jumps into its formatted shape. */
export function preloadMarkdown(): void {
	void loadMarkdown();
}

/** Rendered once, out of sight, so the reader is ready by the time the first message needs it (a lazy part suspends the first time it is drawn). */
export function MarkdownPrimer() {
	return (
		<Suspense fallback={null}>
			<Markdown text="" />
		</Suspense>
	);
}

/** A message, Stand explanation or Markdown file as formatted text. */
export const MessageText = memo(function MessageText({ text }: { text: string }) {
	return (
		<Suspense fallback={<span className="pwa-plain">{text}</span>}>
			<Markdown text={text} />
		</Suspense>
	);
});
