import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stagedAttachmentParts } from "./messageAttachments";

// The message Go writes around what the owner hands the assistant (see
// captureMessage in backend/internal/service/assistant/capture.go). The Go test
// checks the wrapper against this same file, so the two cannot drift apart: a new
// line in the wrapper breaks the Go test, and a photo list the chat does not know
// how to cut off breaks this one.
const GOLDEN = resolve(__dirname, "../../../../../backend/internal/service/assistant/testdata/capture_message.golden");

describe("the assistant's capture message", () => {
	it("shows only the source and date line and the owner's words; the photo list becomes tiles", () => {
		const message = readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
		const { body, attachments } = stagedAttachmentParts(message);
		expect(body).toBe("Vastleggen (bron: telefoon, datum: 2027-01-05)\nWelk bedrag staat op deze bon?");
		expect(attachments).toEqual([".ao/attachments/attachment-0f3a9c.png"]);
	});

	it("carries no instruction lines", () => {
		const { body } = stagedAttachmentParts(readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, ""));
		expect(body.split("\n")).toHaveLength(2);
	});
});
