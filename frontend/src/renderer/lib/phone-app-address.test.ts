import { describe, expect, it } from "vitest";
import { phoneAppAddresses } from "./phone-app-address";

describe("phoneAppAddresses", () => {
	it("opens /m/ on every advertised endpoint, HTTPS first, Tailscale before the tunnel", () => {
		expect(
			phoneAppAddresses([
				{ kind: "lan", host: "192.168.1.84", port: 3011, secure: false },
				{ kind: "tailscale", host: "pc.tailnet.ts.net", port: 443, secure: true },
				{ kind: "tunnel", host: "ayo.example.com", port: 443, secure: true },
			]).map((address) => address.url),
		).toEqual(["https://pc.tailnet.ts.net/m/", "https://ayo.example.com/m/", "http://192.168.1.84:3011/m/"]);
	});

	it("lists a Tailscale machine once when it has an HTTPS address", () => {
		expect(
			phoneAppAddresses([
				{ kind: "tailscale", host: "100.72.46.7", port: 3011, secure: false },
				{ kind: "tailscale", host: "pc.ts.net", port: 8443, secure: true },
			]).map((address) => address.url),
		).toEqual(["https://pc.ts.net:8443/m/"]);
	});

	it("brackets IPv6 and keeps non-default ports", () => {
		expect(phoneAppAddresses([{ kind: "lan", host: "fd00::5", port: 3011, secure: false }])[0]?.url).toBe("http://[fd00::5]:3011/m/");
		expect(phoneAppAddresses([{ kind: "tailscale", host: "pc.ts.net", port: 8443, secure: true }])[0]?.url).toBe("https://pc.ts.net:8443/m/");
	});

	it("skips endpoints without an address and handles none", () => {
		expect(phoneAppAddresses([{ kind: "lan", host: "", port: 3011, secure: false }])).toEqual([]);
		expect(phoneAppAddresses(undefined)).toEqual([]);
	});
});
