import { describe, expect, it } from "vitest";
import { DEFAULT_DAEMON_SENTRY_DSN, DEFAULT_ELECTRON_SENTRY_DSN } from "./sentry-config";

describe("Sentry config", () => {
	it("ships no DSN: crash reporting is hard off in every build", () => {
		expect(DEFAULT_DAEMON_SENTRY_DSN).toBe("");
		expect(DEFAULT_ELECTRON_SENTRY_DSN).toBe("");
	});
});
