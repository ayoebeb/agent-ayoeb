import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetToasts, showToast, toastNow } from "./toast";
import { flushHeld, hasHeld, holdSend, resetUndoSend, UNDO_MS, watchBackground } from "./undo-send";

beforeEach(() => {
	vi.useFakeTimers();
	resetUndoSend();
});

afterEach(() => {
	resetUndoSend();
	resetToasts();
	vi.useRealTimers();
});

const hold = (key: string, send = vi.fn(async () => undefined)) => {
	holdSend({ key, label: key, send });
	return send;
};

describe("een antwoord ongedaan maken", () => {
	it("wacht 5 seconden en stuurt dan één keer", async () => {
		const send = hold("a");
		expect(UNDO_MS).toBe(5000);
		await vi.advanceTimersByTimeAsync(4999);
		expect(send).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2);
		expect(send).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("stuurt niets als je het ongedaan maakt", async () => {
		const send = hold("a");
		toastNow()?.action?.run();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).not.toHaveBeenCalled();
		expect(hasHeld()).toBe(false);
	});

	it("stuurt meteen als er een volgend antwoord komt", async () => {
		const first = hold("a");
		const second = hold("b");
		await vi.advanceTimersByTimeAsync(0);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(6000);
		expect(second).toHaveBeenCalledTimes(1);
		expect(first).toHaveBeenCalledTimes(1);
	});

	it("stuurt meteen als de app naar de achtergrond gaat, en niet nog een keer als de tijd om is", async () => {
		const stop = watchBackground();
		const send = hold("a");
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).toHaveBeenCalledTimes(1);
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
		stop();
	});

	it("stuurt meteen als de pagina sluit", async () => {
		const stop = watchBackground();
		const send = hold("a");
		window.dispatchEvent(new Event("pagehide"));
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledTimes(1);
		stop();
	});

	it("flushHeld stuurt wat wacht, en twee keer aanroepen stuurt niet dubbel", async () => {
		const send = hold("a");
		flushHeld();
		flushHeld();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("laat zien dat versturen mislukte, en probeert het op verzoek meteen opnieuw", async () => {
		const send = vi.fn().mockRejectedValueOnce(new Error("weg")).mockResolvedValue(undefined);
		hold("a", send);
		await vi.advanceTimersByTimeAsync(5001 + 300);
		const toast = toastNow();
		expect(toast?.tone).toBe("error");
		expect(toast?.text).toMatch(/niet gelukt/);
		toast?.action?.run();
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("laat een andere melding wachten tot Ongedaan maken klaar is, en laat hem dan zien", async () => {
		hold("a");
		showToast("Voor later bewaard");
		expect(toastNow()?.action?.label).toBe("Ongedaan maken");
		toastNow()?.action?.run();
		expect(toastNow()?.text).toBe("Voor later bewaard");
	});

	it("toont de wachtende melding ook als het antwoord weggaat zonder ongedaan te maken", async () => {
		hold("a");
		showToast("Voor later bewaard");
		await vi.advanceTimersByTimeAsync(5001);
		expect(toastNow()?.text).toBe("Voor later bewaard");
	});
});
