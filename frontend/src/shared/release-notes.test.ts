import { expect, test } from "vitest";
import { isNetErrorMessage, normalizeReleaseNotes } from "./release-notes";

test("detects Chromium network-stack errors", () => {
	expect(isNetErrorMessage("net::ERR_FAILED")).toBe(true);
	expect(isNetErrorMessage("net::ERR_CONNECTION_RESET")).toBe(true);
	// Anchored at the start — a net:: substring elsewhere is not the wedge signature.
	expect(isNetErrorMessage("Error: net::ERR_FAILED")).toBe(false);
	expect(isNetErrorMessage("HttpError: 404")).toBe(false);
	expect(isNetErrorMessage(undefined)).toBe(false);
});


test("keeps links, bullets and headings from GitHub's HTML release notes", () => {
	const html = [
		"<p><strong>Changes in this nightly</strong></p>",
		"<ul>",
		'<li>Avoid inactive warning by <a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/person">@person</a> in <a href="https://github.com/Untrivial-ai/agent-orchestrator/pull/6972" data-hovercard-type="pull_request">#6972</a></li>',
		'<li>1 more linked change is included in the <a href="https://github.com/Untrivial-ai/agent-orchestrator/compare/v0.14.4-nightly.202610200854...v0.14.4-nightly.202610201803">full comparison</a>.</li>',
		"</ul>",
		"<p><strong>Build details</strong></p>",
		"<ul>",
		"<li>Built: <code>2026-10-20 18:03 UTC</code></li>",
		"</ul>",
	].join("\n");

	expect(normalizeReleaseNotes(html)).toBe([
		"**Changes in this nightly**",
		"",
		"- Avoid inactive warning by @person in [#6972](https://github.com/Untrivial-ai/agent-orchestrator/pull/6972)",
		"- 1 more linked change is included in the [full comparison](https://github.com/Untrivial-ai/agent-orchestrator/compare/v0.14.4-nightly.202610200854...v0.14.4-nightly.202610201803).",
		"",
		"**Build details**",
		"",
		"- Built: `2026-10-20 18:03 UTC`",
	].join("\n"));
});

test("drops links it cannot carry safely as Markdown", () => {
	expect(normalizeReleaseNotes('<p>See <a href="javascript:alert(1)">this</a> and <a href="http://example.com">that</a></p>'))
		.toBe("See this and that");
});

test("leaves Markdown release notes unchanged", () => {
	const markdown = "**Changes**\n\n- Fix it by @person in [#1](https://github.com/Untrivial-ai/agent-orchestrator/pull/1)";
	expect(normalizeReleaseNotes(markdown)).toBe(markdown);
});

test("leaves loose Markdown lists and inline code untouched", () => {
	const markdown = "- First change\n\n- Second change with `a<b>c`";
	expect(normalizeReleaseNotes(markdown)).toBe("- First change\n\n- Second change with `ac`");
});

test("keeps nested HTML list items on their own lines", () => {
	expect(normalizeReleaseNotes("<ul><li>Parent<ul><li>Nested</li></ul></li><li>Sibling</li></ul>"))
		.toBe("- Parent\n- Nested\n- Sibling");
});

test("reads quoted href values even when another attribute contains >", () => {
	expect(normalizeReleaseNotes(
		"<p><a title=\"a > b\" href='https://github.com/Untrivial-ai/agent-orchestrator/pull/1'>#1</a></p>",
	)).toBe("[#1](https://github.com/Untrivial-ai/agent-orchestrator/pull/1)");
});
