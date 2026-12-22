import { render, screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { phoneAppAddresses } from "../../lib/phone-app-address";
import { ConnectMobileWebApp } from "./ConnectMobileWebApp";

const lan = { kind: "lan", host: "192.168.1.84", port: 3011, secure: false };

test("shows the phone app address and the three Add to Home Screen steps", () => {
	render(<ConnectMobileWebApp addresses={phoneAppAddresses([lan])} />);

	const panel = screen.getByRole("region", { name: "Ayo on your phone" });
	expect(within(panel).getByTestId("mobile-web-app-address")).toHaveTextContent("http://192.168.1.84:3011/m/");
	expect(within(panel).getAllByRole("listitem").filter((item) => item.closest("ol"))).toHaveLength(3);
	expect(within(panel).getByText(/Add to Home Screen/, { selector: "h4" })).toBeInTheDocument();
	// A plain address is for the home network; the note says what to use away from home.
	expect(within(panel).getByText(/Away from home, use an HTTPS address/)).toBeInTheDocument();
});

test("drops the home-network note once an HTTPS address is on offer, and shows its children", () => {
	render(
		<ConnectMobileWebApp addresses={phoneAppAddresses([lan, { kind: "tunnel", host: "ayo.example.com", port: 443, secure: true }])}>
			<p>password slot</p>
		</ConnectMobileWebApp>,
	);

	expect(screen.queryByText(/Away from home, use an HTTPS address/)).not.toBeInTheDocument();
	expect(screen.getByText("password slot")).toBeInTheDocument();
});

test("shows nothing before the daemon advertises an endpoint", () => {
	const { container } = render(<ConnectMobileWebApp addresses={[]} />);
	expect(container).toBeEmptyDOMElement();
});
