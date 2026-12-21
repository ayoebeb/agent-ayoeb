import { useCloudGate } from "../hooks/useCloudGate";
import { CloudLocalSignInDialog } from "./CloudLocalSignInDialog";

// Mounted once at the app root. Renders the local sign-in dialog. Signing in
// never prompts for a harness login: that lives only on the Harness settings
// page.
export function CloudOnboardingGate() {
	const { cloudEnabled } = useCloudGate();
	if (!cloudEnabled) return null;
	return <CloudLocalSignInDialog />;
}
