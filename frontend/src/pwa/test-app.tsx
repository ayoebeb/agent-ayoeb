import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { resetSeen } from "./lib/seen";
import { resetToasts } from "./lib/toast";
import { resetKeptPhotos } from "./lib/use-photos";
import { resetUndoSend } from "./lib/undo-send";
import { message, project, session, snapshot, standItem } from "./test-pc";

export const PASSWORD = "geheim12";

export function signedIn() {
	window.localStorage.setItem("ao.pwa.password", PASSWORD);
}

/** Zet de hooks van een testbestand: een schone telefoon voor elke test. */
export function cleanPhone() {
beforeEach(() => {
	window.localStorage.clear();
	window.sessionStorage.clear();
	resetSeen();
	resetUndoSend();
	resetToasts();
	resetKeptPhotos();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
}

export const baseRoutes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("kas", "Kassa"), project("reis", "Reisplanner")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "kas-orch", kind: "orchestrator", projectId: "kas", displayName: "Kassa", lastEventAt: "2026-12-22T09:00:00Z" })] },
	"GET /api/v1/sessions": { sessions: [session({ id: "kas-1", projectId: "kas", displayName: "Betaling koppelen" })] },
	"GET /api/v1/stand": { items: [standItem({ projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", id: "q1", title: "Welke provider?", options: [{ label: "Mollie", recommended: true }, { label: "Stripe", recommended: false }] })], auto: [] },
	"GET /api/v1/sessions/kas-orch/conversation": snapshot([message(1, "user", "Status?"), message(2, "assistant", "Twee dingen wachten op review.")]),
	"GET /api/v1/autopilot": { runs: [] },
	"GET /api/v1/agents/accounts": { accounts: [] },
	"GET /api/v1/agents/accounts/limit-prompts": { prompts: [] },
};

