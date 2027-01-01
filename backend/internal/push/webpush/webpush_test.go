package webpush

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// allowAny lets a test talk to its own httptest server, which is not a push
// service; the production policy is tested on its own below.
type allowAny struct{}

func (allowAny) Allowed(string) error { return nil }

// The example of RFC 8291 section 5: "When I grow up, I want to be a watermelon".
const (
	rfcAuth     = "BTBZMqHH6r4Tts7J_aSIgg"
	rfcReceiver = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
	rfcSender   = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
	rfcBody     = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
		"mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
		"pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
)

func TestEncryptMatchesTheRFC8291Example(t *testing.T) {
	want, err := b64.DecodeString(rfcBody)
	if err != nil {
		t.Fatal(err)
	}
	sd, _ := b64.DecodeString(rfcSender)
	sender, err := ecdh.P256().NewPrivateKey(sd)
	if err != nil {
		t.Fatal(err)
	}
	receiver, _ := b64.DecodeString(rfcReceiver)
	auth, _ := b64.DecodeString(rfcAuth)
	// The salt is the first 16 bytes of the message the RFC shows.
	got, err := encryptWith([]byte("When I grow up, I want to be a watermelon"), receiver, auth, sender, want[:16])
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("body differs from the RFC 8291 example:\n got %s\nwant %s", b64.EncodeToString(got), rfcBody)
	}
}

// browserDecrypt is what a browser does (RFC 8291 section 3.4 and RFC 8188).
func browserDecrypt(t *testing.T, receiver *ecdh.PrivateKey, auth, body []byte) []byte {
	t.Helper()
	salt := body[:16]
	if rs := binary.BigEndian.Uint32(body[16:20]); rs != 4096 {
		t.Fatalf("record size %d", rs)
	}
	idlen := int(body[20])
	senderPub := body[21 : 21+idlen]
	ct := body[21+idlen:]
	pub, err := ecdh.P256().NewPublicKey(senderPub)
	if err != nil {
		t.Fatal(err)
	}
	shared, err := receiver.ECDH(pub)
	if err != nil {
		t.Fatal(err)
	}
	prk, _ := hkdf.Extract(sha256.New, shared, auth)
	info := append(append([]byte("WebPush: info\x00"), receiver.PublicKey().Bytes()...), senderPub...)
	ikm, _ := hkdf.Expand(sha256.New, prk, string(info), 32)
	prk2, _ := hkdf.Extract(sha256.New, ikm, salt)
	cek, _ := hkdf.Expand(sha256.New, prk2, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Expand(sha256.New, prk2, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		t.Fatalf("a browser cannot read the message: %v", err)
	}
	if plain[len(plain)-1] != 0x02 {
		t.Fatal("last record delimiter missing")
	}
	return plain[:len(plain)-1]
}

type phone struct {
	priv *ecdh.PrivateKey
	auth []byte
}

func newPhone(t *testing.T) phone {
	t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	return phone{priv, auth}
}

func (p phone) input(endpoint string) Input {
	return Input{
		Endpoint: endpoint, P256dh: b64.EncodeToString(p.priv.PublicKey().Bytes()), Auth: b64.EncodeToString(p.auth),
		AppURL: "https://pc.example.ts.net/m/", Timezone: "Europe/Amsterdam", QuietFrom: "23:00", QuietTo: "07:30",
	}
}

func TestEncryptRoundTripAndLimits(t *testing.T) {
	p := newPhone(t)
	body, err := Encrypt([]byte("hallo"), p.priv.PublicKey().Bytes(), p.auth)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(browserDecrypt(t, p.priv, p.auth, body)); got != "hallo" {
		t.Fatalf("decrypted %q", got)
	}
	if _, err := Encrypt(make([]byte, MaxPayload+1), p.priv.PublicKey().Bytes(), p.auth); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("too long payload: %v", err)
	}
	if MaxPayload != 3993 {
		t.Fatalf("MaxPayload = %d, RFC 8291 section 4 allows 3993", MaxPayload)
	}
	// The whole body, header included, must fit the 4096 bytes every push service accepts.
	full, err := Encrypt(make([]byte, MaxPayload), p.priv.PublicKey().Bytes(), p.auth)
	if err != nil {
		t.Fatalf("payload at the limit: %v", err)
	}
	if len(full) != 4096 {
		t.Fatalf("body at the limit is %d bytes, want 4096", len(full))
	}
	// A point that is not on the curve is refused (RFC 8291 section 7).
	bad := append([]byte{4}, make([]byte, 64)...)
	if _, err := Encrypt([]byte("x"), bad, p.auth); err == nil {
		t.Fatal("a key off the curve was accepted")
	}
	if _, err := Encrypt([]byte("x"), p.priv.PublicKey().Bytes(), p.auth[:8]); err == nil {
		t.Fatal("a short auth secret was accepted")
	}
}

func TestVAPIDHeaderIsSignedAndScopedToTheService(t *testing.T) {
	keys, err := LoadOrCreateKeys(t.TempDir() + "/k.json")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	header, err := keys.authorization("https://web.push.apple.com/abc/def", "https://example.org/contact", now)
	if err != nil {
		t.Fatal(err)
	}
	rest, ok := strings.CutPrefix(header, "vapid t=")
	if !ok {
		t.Fatalf("header %q", header)
	}
	jwt, k, ok := strings.Cut(rest, ", k=")
	if !ok || k != keys.PublicKey() {
		t.Fatal("the header must carry the public key")
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt %q", jwt)
	}
	claimsRaw, _ := b64.DecodeString(parts[1])
	var claims struct {
		Aud, Sub string
		Exp      int64
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		t.Fatal(err)
	}
	if claims.Aud != "https://web.push.apple.com" || claims.Sub != "https://example.org/contact" {
		t.Fatalf("claims %+v", claims)
	}
	if lifetime := time.Unix(claims.Exp, 0).Sub(now); lifetime <= 0 || lifetime > 24*time.Hour {
		t.Fatalf("a token must live under 24 hours (RFC 8292), got %v", lifetime)
	}
	sig, _ := b64.DecodeString(parts[2])
	pub, _ := b64.DecodeString(k)
	verifier, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pub)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if len(sig) != 64 || !ecdsa.Verify(verifier, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("the signature does not verify with the public key")
	}
}

func TestKeysAreKeptPrivateAndStable(t *testing.T) {
	path := t.TempDir() + "/mobile/k.json"
	first, err := LoadOrCreateKeys(path)
	if err != nil {
		t.Fatal(err)
	}
	again, err := LoadOrCreateKeys(path)
	if err != nil {
		t.Fatal(err)
	}
	if first.PublicKey() != again.PublicKey() {
		t.Fatal("the key changed between loads: every phone would have to subscribe again")
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(path)
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("key file mode %v", info.Mode().Perm())
		}
	}
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateKeys(path); err == nil {
		t.Fatal("a damaged key file must not be replaced silently")
	}
}

func TestOnlyKnownPushServicesAreAllowed(t *testing.T) {
	ok := []string{
		"https://web.push.apple.com/QAbc",
		"https://api.sandbox.push.apple.com/x",
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://updates.push.services.mozilla.com/wpush/v2/abc",
		"https://par02p.notify.windows.com/w/?token=abc",
		"https://web.push.apple.com:443/x",
	}
	for _, endpoint := range ok {
		if err := KnownServices.Allowed(endpoint); err != nil {
			t.Errorf("%s refused: %v", endpoint, err)
		}
	}
	bad := []string{
		"http://web.push.apple.com/x",
		"https://evil.example/x",
		"https://web.push.apple.com.evil.example/x",
		"https://evilpush.apple.com.example/x",
		"https://notpush.apple.com/x",
		"https://fcm.googleapis.com@evil.example/x",
		"https://user:pw@web.push.apple.com/x",
		"https://web.push.apple.com:8443/x",
		"https://127.0.0.1/x",
		"https://[::1]/x",
		"https://localhost/x",
		"https://web.push.apple.com./x",
		"https://googleapis.com/x",
		"https://web.push.apple.com/x#frag",
		"ftp://web.push.apple.com/x",
		"//web.push.apple.com/x",
		"web.push.apple.com/x",
		"",
	}
	for _, endpoint := range bad {
		if err := KnownServices.Allowed(endpoint); err == nil {
			t.Errorf("%q was allowed", endpoint)
		}
	}
}

func TestStoreValidatesAndPersists(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/mobile/subs.json"
	store, err := OpenStore(path, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := newPhone(t)
	good := p.input("https://web.push.apple.com/abc")
	if _, err := store.Upsert(good); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*Input){
		"endpoint of an unknown service": func(in *Input) { in.Endpoint = "https://evil.example/x" },
		"key off the curve":              func(in *Input) { in.P256dh = b64.EncodeToString(append([]byte{4}, make([]byte, 64)...)) },
		"short auth secret":              func(in *Input) { in.Auth = b64.EncodeToString([]byte("short")) },
		"app address over http":          func(in *Input) { in.AppURL = "http://pc.local/m/" },
		"app address outside /m/":        func(in *Input) { in.AppURL = "https://pc.example/other/" },
		"unknown time zone":              func(in *Input) { in.Timezone = "Mars/Olympus" },
		"empty time zone":                func(in *Input) { in.Timezone = "" },
		"half a quiet range":             func(in *Input) { in.QuietTo = "" },
		"quiet hour that is no time":     func(in *Input) { in.QuietFrom = "24:00" },
	} {
		in := good
		mutate(&in)
		if _, err := store.Upsert(in); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	// No quiet hours at all is a valid choice.
	off := good
	off.QuietFrom, off.QuietTo = "", ""
	if _, err := store.Upsert(off); err != nil {
		t.Fatalf("no quiet hours: %v", err)
	}
	reopened, err := OpenStore(path, nil)
	if err != nil {
		t.Fatal(err)
	}
	subs := reopened.List()
	if len(subs) != 1 || subs[0].QuietFrom != "" || subs[0].Timezone != "Europe/Amsterdam" {
		t.Fatalf("after reopening: %+v", subs)
	}
	if ok, _ := reopened.Remove(good.Endpoint); !ok {
		t.Fatal("remove")
	}
	if ok, _ := reopened.Remove(good.Endpoint); ok {
		t.Fatal("removing twice must report that nothing was there")
	}
}

func TestStoreDropsAHandEditedEndpointItWouldRefuse(t *testing.T) {
	path := t.TempDir() + "/subs.json"
	raw := `{"subscriptions":[{"id":"aaaa","endpoint":"https://evil.example/x","p256dh":"x","auth":"y"}]}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore(path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(store.List()) != 0 {
		t.Fatal("an address outside the push services was loaded")
	}
}

func TestStoreKeepsAtMostTenPhones(t *testing.T) {
	store, _ := OpenStore(t.TempDir()+"/s.json", nil)
	tick := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	store.now = func() time.Time { tick = tick.Add(time.Minute); return tick }
	for i := range 12 {
		if _, err := store.Upsert(newPhone(t).input("https://web.push.apple.com/" + strconv.Itoa(i))); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(store.List()); n != 10 {
		t.Fatalf("%d subscriptions", n)
	}
	if _, ok := store.Get("https://web.push.apple.com/0"); ok {
		t.Fatal("the oldest should have been dropped")
	}
}

type fakePush struct {
	*httptest.Server
	mu     sync.Mutex
	status int
	// retryAfter, when set, is sent back as the Retry-After header.
	retryAfter string
	calls      []*http.Request
	bodies     [][]byte
}

func newFakePush(t *testing.T, status int) *fakePush {
	t.Helper()
	f := &fakePush{status: status}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := make([]byte, 5000)
		n, _ := r.Body.Read(body)
		f.mu.Lock()
		f.calls = append(f.calls, r)
		f.bodies = append(f.bodies, body[:n])
		status, retryAfter := f.status, f.retryAfter
		f.mu.Unlock()
		if retryAfter != "" {
			w.Header().Set("Retry-After", retryAfter)
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakePush) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func openService(t *testing.T) *Service {
	t.Helper()
	svc, err := Open(t.TempDir(), Options{Policy: allowAny{}})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func TestDeliverEncryptsForThePhoneAndSignsForTheService(t *testing.T) {
	fake := newFakePush(t, http.StatusCreated)
	svc := openService(t)
	p := newPhone(t)
	sub, err := svc.Subscribe(p.input(fake.URL + "/push/abc"))
	if err != nil {
		t.Fatal(err)
	}
	badge := 3
	out, err := svc.Deliver(context.Background(), sub, Notice{Title: "Bali", Body: "Kies een kleur", Open: "?kaart=p%2Fi", Tag: "card", Badge: &badge})
	if err != nil || out != Delivered {
		t.Fatalf("outcome %v err %v", out, err)
	}
	req := fake.calls[0]
	if req.Method != http.MethodPost || req.URL.Path != "/push/abc" {
		t.Fatalf("%s %s", req.Method, req.URL.Path)
	}
	if req.Header.Get("Content-Encoding") != "aes128gcm" || req.Header.Get("TTL") == "" || req.Header.Get("Urgency") != "high" {
		t.Fatalf("headers %v", req.Header)
	}
	if !strings.HasPrefix(req.Header.Get("Authorization"), "vapid t=") || !strings.HasSuffix(req.Header.Get("Authorization"), ", k="+svc.PublicKey()) {
		t.Fatal("no VAPID header")
	}
	if topic := req.Header.Get("Topic"); topic == "" || len(topic) > 32 {
		t.Fatalf("topic %q", topic)
	}
	plain := browserDecrypt(t, p.priv, p.auth, fake.bodies[0])
	var payload struct {
		WebPush      int `json:"web_push"`
		Notification struct {
			Title, Body, Navigate string
			AppBadge              string `json:"app_badge"`
			Silent                bool
		} `json:"notification"`
	}
	if err := json.Unmarshal(plain, &payload); err != nil {
		t.Fatal(err)
	}
	n := payload.Notification
	if payload.WebPush != 8030 || n.Title != "Bali" || n.Body != "Kies een kleur" || n.Silent || n.AppBadge != "3" {
		t.Fatalf("payload %s", plain)
	}
	if n.Navigate != "https://pc.example.ts.net/m/?kaart=p%2Fi" {
		t.Fatalf("navigate %q", n.Navigate)
	}
	if strings.Contains(string(fake.bodies[0]), "Kies een kleur") {
		t.Fatal("the text travelled unencrypted")
	}
}

func TestAPushServiceThatSaysGoneRemovesTheSubscription(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusGone} {
		fake := newFakePush(t, status)
		svc := openService(t)
		sub, err := svc.Subscribe(newPhone(t).input(fake.URL + "/x"))
		if err != nil {
			t.Fatal(err)
		}
		out, _ := svc.Deliver(context.Background(), sub, Notice{Title: "t"})
		if out != Gone {
			t.Fatalf("%d: outcome %v", status, out)
		}
		if len(svc.Subscriptions()) != 0 {
			t.Fatalf("%d: the dead subscription stays", status)
		}
	}
}

func TestOtherFailuresKeepTheSubscriptionAndNameNothingPrivate(t *testing.T) {
	fake := newFakePush(t, http.StatusInternalServerError)
	svc := openService(t)
	sub, _ := svc.Subscribe(newPhone(t).input(fake.URL + "/secret-token"))
	out, err := svc.Deliver(context.Background(), sub, Notice{Title: "t"})
	if out != Failed || err == nil {
		t.Fatalf("outcome %v err %v", out, err)
	}
	if strings.Contains(err.Error(), "secret-token") || strings.Contains(err.Error(), fake.URL) {
		t.Fatalf("the error names the endpoint: %v", err)
	}
	if len(svc.Subscriptions()) != 1 {
		t.Fatal("a server error must not remove a subscription")
	}
	// A refused connection must not leak the address either.
	fake.Close()
	_, err = svc.Deliver(context.Background(), sub, Notice{Title: "t"})
	if err == nil || strings.Contains(err.Error(), "secret-token") || strings.Contains(err.Error(), "127.0.0.1") {
		t.Fatalf("connection error %v", err)
	}
}

func TestARedirectIsNeverFollowed(t *testing.T) {
	elsewhere := newFakePush(t, http.StatusCreated)
	redirecting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, elsewhere.URL+"/inside", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(redirecting.Close)
	svc := openService(t)
	sub, _ := svc.Subscribe(newPhone(t).input(redirecting.URL + "/x"))
	out, _ := svc.Deliver(context.Background(), sub, Notice{Title: "t"})
	if out == Delivered || elsewhere.count() != 0 {
		t.Fatalf("a redirect led the daemon to another address (outcome %v, calls %d)", out, elsewhere.count())
	}
}

func TestTheDaemonNeverCallsAnAddressOutsideThePushServices(t *testing.T) {
	fake := newFakePush(t, http.StatusCreated)
	svc, err := Open(t.TempDir(), Options{}) // production policy
	if err != nil {
		t.Fatal(err)
	}
	p := newPhone(t)
	if _, err := svc.Subscribe(p.input(fake.URL + "/x")); err == nil {
		t.Fatal("a subscription for a local address was stored")
	}
	// Even a stored row that got past the store is refused at send time.
	sub := Subscription{ID: "x", Endpoint: fake.URL + "/x", P256dh: p.input("").P256dh, Auth: p.input("").Auth, AppURL: "https://a/m/"}
	if out, err := svc.Deliver(context.Background(), sub, Notice{Title: "t"}); out != Failed || err == nil {
		t.Fatalf("outcome %v err %v", out, err)
	}
	if fake.count() != 0 {
		t.Fatal("the daemon called the address")
	}
}

func TestNoticeTextIsOneShortPlainLine(t *testing.T) {
	long := strings.Repeat("woord ", 100)
	raw := Notice{Title: "Bali\nPOS\u202e", Body: long}.Payload("https://pc.example/m/")
	var payload struct {
		Notification struct{ Title, Body, Navigate string } `json:"notification"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatal(err)
	}
	n := payload.Notification
	if n.Title != "Bali POS" {
		t.Fatalf("title %q", n.Title)
	}
	if r := []rune(n.Body); len(r) > maxBodyRunes || !strings.HasSuffix(n.Body, "…") {
		t.Fatalf("body %d runes", len(r))
	}
	// A target that is not a query string cannot move the tap to another address.
	for _, open := range []string{"https://evil.example/", "//evil.example", "/other"} {
		got := Notice{Title: "t", Open: open}.Payload("https://pc.example/m/")
		if !strings.Contains(string(got), `"navigate":"https://pc.example/m/"`) {
			t.Fatalf("open %q gave %s", open, got)
		}
	}
	if n.Navigate != "https://pc.example/m/" {
		t.Fatalf("navigate %q", n.Navigate)
	}
}
