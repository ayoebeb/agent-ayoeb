// Helpers for the auto-updater: network-error detection and release-note bounding.

/**
 * True when the error is a Chromium network-stack failure (`net::ERR_*`). A
 * wedged network stack makes every updater request fail this way until the app
 * restarts, so the updater keys user-facing restart guidance off this (#3526).
 * Anchored at the start: that is how Chromium surfaces these errors.
 */
export function isNetErrorMessage(message: string | undefined): boolean {
	return /^net::/i.test(message ?? "");
}

/** Longest release-note text worth pushing to the renderer. */
export const RELEASE_NOTES_MAX_CHARS = 4000;

/** Trims and bounds release notes that have already been flattened to text. */
export function boundPlainReleaseNotes(notes: string | null | undefined): string | undefined {
	const text = (notes ?? "").trim();
	if (text === "") return undefined;
	return text.length > RELEASE_NOTES_MAX_CHARS
		? `${text.slice(0, RELEASE_NOTES_MAX_CHARS).trimEnd()}…`
		: text;
}

// Attribute values may themselves contain ">", so anchors are matched quote-aware.
const HTML_ANCHOR_PATTERN = /<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/a>/gi;
// Only notes rendered as HTML (releases.atom) are rewritten; a Markdown body
// from the API must pass through unchanged.
const HTML_BLOCK_PATTERN = /<(?:p|ul|ol|li|div|h[1-6])(?:\s[^>]*)?>/i;

/** Rewrites an HTML anchor as a Markdown link; mentions and non-https links keep only their text. */
function htmlAnchorToMarkdown(_match: string, attributes: string, inner: string): string {
	// Escaped only once it becomes a link label: a mention such as
	// "@dependabot[bot]" must stay intact for the attribution cleanup.
	const text = inner.replace(/<[^>]*>/g, "").trim();
	const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
	const url = (href?.[1] ?? href?.[2] ?? "").replace(/&amp;/gi, "&");
	if (text === "" || text.startsWith("@") || !/^https:\/\/[^\s()]+$/.test(url)) return text;
	return `[${text.replace(/[[\]]/g, "\\$&")}](${url})`;
}

/**
 * Flattens electron-updater's release notes into Markdown text.
 *
 * The value comes from the release feed, so it is remote content: it arrives as
 * a string or a per-version array, and for the GitHub provider it is the
 * release body rendered by releases.atom as HTML. Links, list items, bold and
 * code are rewritten as Markdown so the notes render the same as the release
 * body fetched from the API; every other tag is stripped rather than forwarded
 * so no call site can be tempted to inject it as markup. The result is
 * length-capped because a release body has no size limit.
 */
export function normalizeReleaseNotes(
	notes: string | Array<{ version?: string; note?: string | null }> | null | undefined,
): string | undefined {
	const raw = typeof notes === "string"
		? notes
		: Array.isArray(notes)
			? notes.map((entry) => entry?.note ?? "").join("\n\n")
			: "";
	const isHtml = HTML_BLOCK_PATTERN.test(raw);
	const markdown = isHtml
		? raw
			.replace(HTML_ANCHOR_PATTERN, htmlAnchorToMarkdown)
			// The leading break keeps a nested item off its parent's line.
			.replace(/<li(?:\s[^>]*)?>/gi, "\n- ")
			.replace(/<h[1-6](?:\s[^>]*)?>/gi, "\n### ")
			.replace(/<\/?(?:strong|b)(?:\s[^>]*)?>/gi, "**")
			.replace(/<\/?code(?:\s[^>]*)?>/gi, "`")
		: raw;
	const text = markdown
		// Keep block boundaries as line breaks before tags are dropped, so
		// "<li>a</li><li>b</li>" does not collapse into "ab".
		.replace(/<\/(p|div|li|ul|ol|h[1-6]|tr)>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]*>/g, "")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.split("\n")
		.map((line) => line.trim())
		.join("\n")
		.trim();
	// "</li>\n<li>" leaves a blank line that would make the list loose.
	return boundPlainReleaseNotes(isHtml ? text.replace(/^(- .*)\n\n(?=- )/gm, "$1\n") : text);
}
