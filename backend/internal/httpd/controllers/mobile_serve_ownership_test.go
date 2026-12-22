package controllers

import (
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// The owner's PC: 443 serves someone else's app, 8443 is Ayo's bridge (set by
// hand). Ayo must advertise 8443 and must not touch either entry.
func serveOwnershipBridge(t *testing.T, entries []mobilebridge.ServeEntry) (*BridgeService, *int, *int) {
	t.Helper()
	applied, cleared := 0, 0
	b := &BridgeService{
		LAN:                &fakeLAN{},
		ConfigPath:         filepath.Join(t.TempDir(), "mobile", "config.json"),
		DefaultPort:        3011,
		PickLANHosts:       func() []string { return []string{"192.168.1.42"} },
		PickTailscaleHosts: func() []string { return []string{"100.72.46.7"} },
		ApplyServe:         func(int) error { applied++; return nil },
		ClearServe:         func() error { cleared++; return nil },
		QueryTS:            func() mobilebridge.TailscaleInfo { return tsUp },
		ServeEntries:       func() []mobilebridge.ServeEntry { return entries },
	}
	return b, &applied, &cleared
}

func TestStatusAdvertisesAHandMadeSecureTailscaleEntryWithItsRealPort(t *testing.T) {
	b, applied, cleared := serveOwnershipBridge(t, []mobilebridge.ServeEntry{{HTTPSPort: 443, Proxy: 4322}, {HTTPSPort: 8443, Proxy: 3011}})
	if _, err := b.Enable(); err != nil {
		t.Fatalf("enable: %v", err)
	}

	st := b.Status()
	if st.SecurePairing.Enabled {
		t.Fatal("secure pairing must stay off")
	}
	want := mobilebridge.Endpoint{Kind: mobilebridge.KindTailscale, Host: tsUp.Name, Port: 8443, Secure: true}
	found := false
	for _, e := range st.Endpoints {
		if e == want {
			found = true
		}
		if e.Secure && e.Port == 443 {
			t.Errorf("advertised the foreign :443 entry: %+v", e)
		}
	}
	if !found {
		t.Fatalf("endpoints %+v lack %+v", st.Endpoints, want)
	}

	if err := b.Disable(); err != nil {
		t.Fatalf("disable: %v", err)
	}
	b.ShutdownServe()
	if *applied != 0 || *cleared != 0 {
		t.Errorf("applied %d, cleared %d serve entries with secure pairing off, want none", *applied, *cleared)
	}
}

func TestStatusIgnoresServeEntriesThatAreNotTheBridge(t *testing.T) {
	b, _, _ := serveOwnershipBridge(t, []mobilebridge.ServeEntry{{HTTPSPort: 443, Proxy: 4322}})
	if _, err := b.Enable(); err != nil {
		t.Fatalf("enable: %v", err)
	}
	for _, e := range b.Status().Endpoints {
		if e.Secure {
			t.Errorf("unexpected secure endpoint %+v", e)
		}
	}
}

func TestSecurePairingReportsTheRealHTTPSPort(t *testing.T) {
	b, _, _ := serveOwnershipBridge(t, []mobilebridge.ServeEntry{{HTTPSPort: 443, Proxy: 4322}, {HTTPSPort: 8443, Proxy: 3011}})
	if _, err := b.Enable(); err != nil {
		t.Fatalf("enable: %v", err)
	}
	st, err := b.SetSecurePairing(true)
	if err != nil {
		t.Fatalf("SetSecurePairing: %v", err)
	}
	if !st.SecurePairing.Active || st.SecurePairing.Port != 8443 {
		t.Errorf("secure pairing = %+v, want active on 8443", st.SecurePairing)
	}
}
