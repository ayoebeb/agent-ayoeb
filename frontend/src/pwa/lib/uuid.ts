/**
 * A random v4 id. crypto.randomUUID only exists on secure pages (https or
 * localhost), and the phone is also used over the plain http home network.
 * crypto.getRandomValues works on every page, so it is the fallback.
 */
export function newId(): string {
	const api = typeof crypto === "undefined" ? undefined : crypto;
	if (typeof api?.randomUUID === "function") return api.randomUUID();
	const bytes = new Uint8Array(16);
	if (typeof api?.getRandomValues === "function") api.getRandomValues(bytes);
	else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
	return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}
