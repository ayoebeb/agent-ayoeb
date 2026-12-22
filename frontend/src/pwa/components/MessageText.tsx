import { lazy, Suspense } from "react";

// The Markdown reader is its own file of the app: the lists and the sign-in
// screen load without it, and a message shows as plain text until it arrives.
const Markdown = lazy(() => import("./Markdown"));

/** A message, Stand explanation or Markdown file as formatted text. */
export function MessageText({ text }: { text: string }) {
	return (
		<Suspense fallback={<span className="pwa-plain">{text}</span>}>
			<Markdown text={text} />
		</Suspense>
	);
}
