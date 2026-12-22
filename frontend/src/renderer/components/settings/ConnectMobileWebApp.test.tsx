import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { ConnectMobileWebApp } from "./ConnectMobileWebApp";

const lan = { kind: "lan", host: "192.168.1.84", port: 3011, secure: false };

test("shows the phone app address and the three Add to Home Screen steps", () => {
	render(<ConnectMobileWebApp endpoints={[lan]} />);

	const panel = screen.getByRole("region", { name: "Phone web app" });
	expect(within(panel).getByTestId("mobile-web-app-address")).toHaveTextContent("http://192.168.1.84:3011/m/");
	expect(within(panel).getAllByRole("listitem").filter((item) => item.closest("ol"))).toHaveLength(3);
	expect(within(panel).getByText(/Add to Home Screen/, { selector: "h4" })).toBeInTheDocument();
	// A plain address is for the home network; the note says what to use away from home.
	expect(within(panel).getByText(/Away from home, use an HTTPS address/)).toBeInTheDocument();
});

test("a QR code of the first address opens on request", async () => {
	render(<ConnectMobileWebApp endpoints={[lan, { kind: "tunnel", host: "ayo.example.com", port: 443, secure: true }]} />);

	expect(screen.queryByTestId("mobile-web-app-qr")).not.toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Show QR code of the phone app address" }));
	expect(screen.getByTestId("mobile-web-app-qr")).toBeInTheDocument();
	// An HTTPS address is on offer, so the home-network note is not needed.
	expect(screen.queryByText(/Away from home, use an HTTPS address/)).not.toBeInTheDocument();
});

test("shows nothing before the daemon advertises an endpoint", () => {
	const { container } = render(<ConnectMobileWebApp endpoints={[]} />);
	expect(container).toBeEmptyDOMElement();
});
