package api

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wgdash/wgdash/internal/auth"
	"github.com/wgdash/wgdash/internal/store"
	"github.com/wgdash/wgdash/internal/system"
)

func newTestServer(t *testing.T) (*Server, *store.Store, *client) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "s.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetPassword("correct horse"); err != nil {
		t.Fatal(err)
	}
	srv := New(st, system.New(t.TempDir(), true), nil, false)
	srv.SignInLogPath = filepath.Join(t.TempDir(), "signins.json")
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	jar, _ := cookiejar.New(nil)
	return srv, st, &client{t: t, c: &http.Client{Jar: jar}, url: ts.URL}
}

func currentCode(t *testing.T, secret string, offset int64) string {
	t.Helper()
	code, err := auth.TOTPCode(secret, uint64(time.Now().Unix()/30+offset))
	if err != nil {
		t.Fatal(err)
	}
	return code
}

func TestTwoFactorFlow(t *testing.T) {
	_, st, c := newTestServer(t)
	login := func(body string) (int, map[string]any) {
		code, m, _ := c.do("POST", "/api/login", body, false)
		return code, m
	}
	if code, _ := login(`{"password":"correct horse"}`); code != 200 {
		t.Fatalf("login = %d", code)
	}

	// turning two-factor on needs the password again, then a valid code
	if code, _, _ := c.do("POST", "/api/2fa/setup", `{"password":"nope"}`, true); code != 401 {
		t.Fatalf("setup with a wrong password = %d", code)
	}
	code, m, _ := c.do("POST", "/api/2fa/setup", `{"password":"correct horse"}`, true)
	if code != 200 || !strings.HasPrefix(m["uri"].(string), "otpauth://totp/") {
		t.Fatalf("setup: %d %v", code, m)
	}
	secret := m["secret"].(string)
	if code, _, _ := c.do("POST", "/api/2fa/enable", `{"code":"000000"}`, true); code != 400 {
		t.Fatalf("enable with a wrong code = %d", code)
	}
	if st.Snapshot().Settings.Auth.TOTPSecret != "" {
		t.Fatal("two-factor enabled without a valid code")
	}
	code, m, raw := c.do("POST", "/api/2fa/enable", `{"code":"`+currentCode(t, secret, 0)+`"}`, true)
	if code != 200 {
		t.Fatalf("enable: %d %s", code, raw)
	}
	recovery := m["recovery_codes"].([]any)
	if len(recovery) != 8 {
		t.Fatalf("recovery codes: %v", recovery)
	}

	// secrets never reach the browser
	if _, _, raw := c.do("GET", "/api/security", "", false); strings.Contains(raw, secret) || strings.Contains(raw, "hash") {
		t.Fatalf("security view leaks secrets: %s", raw)
	}
	if _, _, raw := c.do("GET", "/api/state", "", false); strings.Contains(raw, secret) || strings.Contains(raw, "totp") {
		t.Fatalf("state leaks two-factor data: %s", raw)
	}

	// signing in now needs the password and a code
	c.do("POST", "/api/logout", "", false)
	if code, m := login(`{"password":"correct horse"}`); code != 401 || m["need_code"] != true {
		t.Fatalf("password alone: %d %v", code, m)
	}
	if code, _, _ := c.do("GET", "/api/state", "", false); code != 401 {
		t.Fatal("password alone opened a session")
	}
	if code, _ := login(`{"password":"correct horse","code":"000000"}`); code != 401 {
		t.Fatalf("wrong code = %d", code)
	}
	// the step used during setup is spent; the next one works, once
	next := currentCode(t, secret, 1)
	if code, m := login(`{"password":"correct horse","code":"` + next + `"}`); code != 200 {
		t.Fatalf("password + code: %d %v", code, m)
	}
	c.do("POST", "/api/logout", "", false)
	if code, _ := login(`{"password":"correct horse","code":"` + next + `"}`); code != 401 {
		t.Fatal("a code was accepted twice")
	}

	// a recovery code works once
	rc := recovery[0].(string)
	if code, m := login(`{"password":"correct horse","code":"` + rc + `"}`); code != 200 {
		t.Fatalf("recovery code: %d %v", code, m)
	}
	c.do("POST", "/api/logout", "", false)
	if code, _ := login(`{"password":"correct horse","code":"` + rc + `"}`); code != 401 {
		t.Fatal("a recovery code was accepted twice")
	}
	if n := len(st.Snapshot().Settings.Auth.RecoveryHashes); n != 7 {
		t.Fatalf("recovery codes left = %d", n)
	}

	// the history shows what happened, newest first
	if code, _ := login(`{"password":"correct horse","code":"` + recovery[1].(string) + `"}`); code != 200 {
		t.Fatal("second recovery code refused")
	}
	_, sec, _ := c.do("GET", "/api/security", "", false)
	signins := sec["signins"].([]any)
	if first := signins[0].(map[string]any); first["ok"] != true || first["method"] != "password + recovery code" {
		t.Fatalf("history: %v", signins)
	}
	if sec["totp_enabled"] != true || sec["recovery_left"].(float64) != 6 {
		t.Fatalf("security view: %v", sec)
	}

	// turning it off needs the password
	if code, _, _ := c.do("POST", "/api/2fa/disable", `{"password":"nope"}`, true); code != 401 {
		t.Fatal("two-factor disabled with a wrong password")
	}
	if code, _, _ := c.do("POST", "/api/2fa/disable", `{"password":"correct horse"}`, true); code != 200 {
		t.Fatal("disable failed")
	}
	c.do("POST", "/api/logout", "", false)
	if code, _ := login(`{"password":"correct horse"}`); code != 200 {
		t.Fatal("password login after disabling two-factor")
	}
}

func TestSignOutEverywhere(t *testing.T) {
	_, _, a := newTestServer(t)
	jar, _ := cookiejar.New(nil)
	b := &client{t: t, c: &http.Client{Jar: jar}, url: a.url}
	for _, c := range []*client{a, b} {
		if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
			t.Fatal("login")
		}
	}
	if code, _, _ := a.do("POST", "/api/sessions/revoke", "", true); code != 200 {
		t.Fatal("revoke")
	}
	if code, _, _ := a.do("GET", "/api/state", "", false); code != 200 {
		t.Fatal("the session that asked must stay signed in")
	}
	if code, _, _ := b.do("GET", "/api/state", "", false); code != 401 {
		t.Fatal("the other session survived")
	}
}

func TestAllowlist(t *testing.T) {
	srv, st, c := newTestServer(t)
	if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
		t.Fatal("login")
	}
	// the test client is on loopback, which is always allowed
	if code, m, _ := c.do("PUT", "/api/settings", `{"access_allow":["10.8.0.0/24"]}`, true); code != 200 {
		t.Fatalf("set allowlist: %d %v", code, m)
	}
	if code, _, _ := c.do("GET", "/api/state", "", false); code != 200 {
		t.Fatal("loopback locked out by the allowlist")
	}

	h := srv.Handler()
	get := func(remote string, hdr map[string]string) int {
		r := httptest.NewRequest("GET", "/api/login/methods", nil)
		r.RemoteAddr = remote
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if code := get("10.8.0.7:5000", nil); code != 200 {
		t.Fatalf("allowed address = %d", code)
	}
	if code := get("198.51.100.9:5000", nil); code != 403 {
		t.Fatalf("address outside the list = %d", code)
	}
	// forged X-Forwarded-For from an untrusted address is ignored
	if code := get("198.51.100.9:5000", map[string]string{"X-Forwarded-For": "10.8.0.7"}); code != 403 {
		t.Fatalf("forged X-Forwarded-For = %d", code)
	}
	// an undeclared local reverse proxy would make every client look like loopback: refuse
	if code := get("127.0.0.1:5000", map[string]string{"X-Forwarded-For": "198.51.100.9"}); code != 403 {
		t.Fatalf("undeclared proxy = %d", code)
	}
	// once the proxy is declared, the real client address decides
	srv.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
	if code := get("127.0.0.1:5000", map[string]string{"X-Forwarded-For": "198.51.100.9"}); code != 403 {
		t.Fatalf("outside address via proxy = %d", code)
	}
	if code := get("127.0.0.1:5000", map[string]string{"X-Forwarded-For": "6.6.6.6, 10.8.0.7"}); code != 200 {
		t.Fatalf("allowed address via proxy = %d", code)
	}
	if code := get("127.0.0.1:5000", map[string]string{"X-Forwarded-For": "10.8.0.7, 198.51.100.9"}); code != 403 {
		t.Fatalf("client-supplied X-Forwarded-For prefix was believed = %d", code)
	}
	srv.TrustedProxies = nil

	// a list that excludes the person saving it is refused
	put := func(remote, body string) int {
		r := httptest.NewRequest("PUT", "/api/settings", strings.NewReader(body))
		r.RemoteAddr = remote
		r.Header.Set("X-WGDash", "1")
		r.AddCookie(&http.Cookie{Name: cookieName, Value: srv.makeToken()})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if code := put("10.8.0.7:5000", `{"access_allow":["192.168.50.0/24"]}`); code != 400 {
		t.Fatalf("self-lockout = %d", code)
	}
	if got := st.Snapshot().Settings.AccessAllow; len(got) != 1 || got[0] != "10.8.0.0/24" {
		t.Fatalf("allowlist changed: %v", got)
	}
	// public access needs HTTPS
	if code := put("10.8.0.7:5000", `{"dashboard_access":"public"}`); code != 400 {
		t.Fatalf("public without TLS = %d", code)
	}
	if code := put("10.8.0.7:5000", `{"dashboard_access":"vpn"}`); code != 200 {
		t.Fatalf("vpn access = %d", code)
	}

	// the shell command clears everything that can lock the admin out
	if err := st.ResetLogin(); err != nil {
		t.Fatal(err)
	}
	if code := get("198.51.100.9:5000", nil); code != 200 {
		t.Fatalf("after reset-login = %d", code)
	}
}

func TestPasswordLoginNeedsPasskey(t *testing.T) {
	_, st, c := newTestServer(t)
	if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
		t.Fatal("login")
	}
	if code, _, _ := c.do("POST", "/api/password-login", `{"password":"correct horse","enabled":false}`, true); code != 400 {
		t.Fatalf("password sign-in turned off without a passkey = %d", code)
	}
	if st.Snapshot().Settings.Auth.PasswordLoginDisabled {
		t.Fatal("password sign-in is off with no passkey")
	}
	// passkeys cannot be bound to an IP address (the test server is 127.0.0.1)
	if code, m, _ := c.do("POST", "/api/passkeys/options", `{"password":"correct horse"}`, true); code != 400 {
		t.Fatalf("passkey on an IP address: %d %v", code, m)
	}
}

func TestBackupAndRestoreEndpoints(t *testing.T) {
	_, st, c := newTestServer(t)
	if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
		t.Fatal("login")
	}
	nid := st.Snapshot().Networks[0].ID
	if code, _, _ := c.do("POST", "/api/peers", `{"name":"phone","network_id":"`+nid+`"}`, true); code != 200 {
		t.Fatal("create peer")
	}
	// the file holds every key: the password is asked again
	if code, _, _ := c.do("POST", "/api/backup", `{"password":"nope"}`, true); code != 401 {
		t.Fatalf("backup with a wrong password = %d", code)
	}
	code, _, backup := c.do("POST", "/api/backup", `{"password":"correct horse","passphrase":"s3cret passphrase"}`, true)
	if code != 200 || !store.BackupEncrypted([]byte(backup)) || strings.Contains(backup, "phone") {
		t.Fatalf("encrypted backup: %d %s", code, backup)
	}

	// change things, then put the backup back
	pid := st.Snapshot().Peers[0].ID
	if code, _, _ := c.do("DELETE", "/api/peers/"+pid, "", true); code != 200 {
		t.Fatal("delete peer")
	}
	if code, m, _ := c.do("POST", "/api/restore", `{"password":"correct horse","passphrase":"wrong","backup":`+backup+`}`, true); code != 400 {
		t.Fatalf("restore with the wrong passphrase: %d %v", code, m)
	}
	if len(st.Snapshot().Peers) != 0 {
		t.Fatal("failed restore changed the state")
	}
	if code, _, _ := c.do("POST", "/api/restore", `{"password":"nope","passphrase":"s3cret passphrase","backup":`+backup+`}`, true); code != 401 {
		t.Fatal("restore with a wrong password accepted")
	}
	code, m, _ := c.do("POST", "/api/restore", `{"password":"correct horse","passphrase":"s3cret passphrase","backup":`+backup+`}`, true)
	if code != 200 || m["ok"] != true {
		t.Fatalf("restore: %d %v", code, m)
	}
	if p := st.Snapshot().Peer(pid); p == nil || p.Name != "phone" {
		t.Fatal("peer not restored")
	}
	// still signed in with the same password: the login is not part of a backup
	if code, _, _ := c.do("GET", "/api/state", "", false); code != 200 {
		t.Fatal("restore signed the admin out")
	}
	if code, _, _ := c.do("POST", "/api/restore", `{"password":"correct horse","backup":{"hello":1}}`, true); code != 400 {
		t.Fatal("a random file was restored")
	}
}

func TestHostProtectionEndpoints(t *testing.T) {
	_, st, c := newTestServer(t)
	if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
		t.Fatalf("login = %d", code)
	}
	code, m, _ := c.do("GET", "/api/host", "", false)
	if code != 200 || m["settings"].(map[string]any)["firewall"] != false {
		t.Fatalf("host: %d %v", code, m)
	}
	checks := m["host"].(map[string]any)["checks"].([]any)
	if len(checks) < 4 || checks[0].(map[string]any)["id"] != "firewall" || checks[0].(map[string]any)["status"] == "ok" {
		t.Fatalf("checks: %v", checks)
	}
	// changing host protection needs the password again
	if code, _, _ := c.do("PUT", "/api/host", `{"firewall":true}`, true); code != 401 {
		t.Fatalf("without the password = %d", code)
	}
	if code, _, _ := c.do("PUT", "/api/host", `{"password":"correct horse","firewall":true,"open_ports":["tcp/abc"]}`, true); code != 400 {
		t.Fatalf("invalid port = %d", code)
	}
	// the test client talks to a loopback listener, which is never cut off
	code, m, _ = c.do("PUT", "/api/host", `{"password":"correct horse","firewall":true,"ssh_guard":true,"harden":true,"open_ports":["tcp/443"]}`, true)
	if code != 200 {
		t.Fatalf("enable: %d %v", code, m)
	}
	h := st.Snapshot().Settings.Host
	if !h.Firewall || !h.SSHGuard || !h.Harden || len(h.OpenPorts) != 1 {
		t.Fatalf("stored: %+v", h)
	}
	first := m["host"].(map[string]any)["checks"].([]any)[0].(map[string]any)
	if first["status"] != "ok" {
		t.Fatalf("firewall check after enabling: %v", first)
	}
	// a backup never carries host protection, so restoring one cannot open or close the host
	if st.Export().Settings.Host.Firewall {
		t.Fatal("host settings are part of the backup")
	}
}

func TestFirewallCutsOff(t *testing.T) {
	srv, st, _ := newTestServer(t)
	req := func(local string) *http.Request {
		r := httptest.NewRequest("PUT", "/api/host", nil)
		return r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, net.TCPAddrFromAddrPort(netip.MustParseAddrPort(local))))
	}
	snap := st.Snapshot()
	snap.Settings.Host.Firewall = true
	if msg := srv.firewallCutsOff(req("127.0.0.1:8080"), snap); msg != "" {
		t.Fatalf("loopback: %s", msg)
	}
	if msg := srv.firewallCutsOff(req("203.0.113.10:8443"), snap); !strings.Contains(msg, "tcp/8443") {
		t.Fatalf("a closed public port was accepted: %q", msg)
	}
	snap.Settings.Host.OpenPorts = []string{"tcp/8443"}
	if msg := srv.firewallCutsOff(req("203.0.113.10:8443"), snap); msg != "" {
		t.Fatalf("an open port: %s", msg)
	}
	snap.Settings.Host.OpenPorts = nil
	if msg := srv.firewallCutsOff(req("10.8.0.1:8080"), snap); msg == "" {
		t.Fatal("the VPN address was accepted although the VPN is not let in")
	}
	snap.Settings.Host.TrustVPN = true
	if msg := srv.firewallCutsOff(req("10.8.0.1:8080"), snap); msg != "" {
		t.Fatalf("trusted VPN: %s", msg)
	}
}

func TestHTTPSEndpoint(t *testing.T) {
	srv, st, c := newTestServer(t)
	if code, _, _ := c.do("PUT", "/api/https", `{"mode":"self"}`, true); code != 401 {
		t.Fatalf("without signing in = %d", code)
	}
	c.do("POST", "/api/login", `{"password":"correct horse"}`, false)

	if code, _, raw := c.do("PUT", "/api/https", `{"mode":"auto"}`, true); code != 400 || !strings.Contains(raw, "hostname") {
		t.Fatalf("Let's Encrypt without a hostname: %d %s", code, raw)
	}
	if code, _, _ := c.do("PUT", "/api/settings", `{"dashboard_access":"public"}`, true); code != 400 {
		t.Fatalf("Internet access without HTTPS = %d", code)
	}
	// from localhost nothing changes for this page, so there is nowhere to send the browser
	secret := st.Snapshot().Settings.Secret
	code, m, raw := c.do("PUT", "/api/https", `{"mode":"self"}`, true)
	if code != 200 || m["reopen"] != nil || st.Snapshot().Settings.TLS != store.TLSSelf {
		t.Fatalf("self-signed: %d %s", code, raw)
	}
	// sessions from before HTTPS end; the page on localhost, which stays on HTTP, gets a new one
	if st.Snapshot().Settings.Secret == secret || m["signed_out"] != false {
		t.Fatalf("turning HTTPS on must end the old sessions: %s", raw)
	}
	if code, m, _ := c.do("GET", "/api/security", "", false); code != 200 || m["tls"] != "self" {
		t.Fatalf("security view: %d %v", code, m["tls"])
	}
	if code, _, _ := c.do("PUT", "/api/settings", `{"dashboard_access":"public"}`, true); code != 200 {
		t.Fatalf("Internet access with HTTPS = %d", code)
	}
	// turning encryption off asks for the password again
	if code, _, _ := c.do("PUT", "/api/https", `{"mode":"off"}`, true); code != 401 {
		t.Fatalf("HTTPS off without the password = %d", code)
	}
	if code, _, raw := c.do("PUT", "/api/https", `{"mode":"off","password":"correct horse"}`, true); code != 400 || !strings.Contains(raw, "Internet") {
		t.Fatalf("HTTPS off while access is Internet: %d %s", code, raw)
	}
	c.do("PUT", "/api/settings", `{"dashboard_access":"local"}`, true)
	secret = st.Snapshot().Settings.Secret
	if code, _, raw := c.do("PUT", "/api/https", `{"mode":"off","password":"correct horse"}`, true); code != 200 || st.Snapshot().Settings.Secret != secret {
		t.Fatalf("HTTPS off: %d %s", code, raw)
	}
	// A change the listeners cannot follow is undone: the choice goes back, nobody is signed out.
	srv.AfterApply = func() error { return errors.New("the dashboard does not answer on 0.0.0.0:8080") }
	srv.Sys.DashPublicBind, srv.BindAll = true, true
	secret = st.Snapshot().Settings.Secret
	if code, _, raw := c.do("PUT", "/api/https", `{"mode":"self"}`, true); code != 500 || !strings.Contains(raw, "stays as it was") {
		t.Fatalf("listener failure: %d %s", code, raw)
	}
	if got := st.Snapshot().Settings; got.TLS != store.TLSOff || got.Secret != secret {
		t.Fatalf("a failed change left HTTPS %q, or signed everyone out", got.TLS)
	}
	if code, _, _ := c.do("GET", "/api/security", "", false); code != 200 {
		t.Fatalf("session lost over a change that did not happen: %d", code)
	}
	srv.AfterApply, srv.BindAll = nil, false
	srv.Sys.DashPublicBind = false

	// Let's Encrypt in place of self-signed takes HTTPS away from the VPN addresses: password again
	c.do("PUT", "/api/settings", `{"endpoint":"vpn.example.com"}`, true)
	c.do("PUT", "/api/https", `{"mode":"self"}`, true)
	if code, _, _ := c.do("PUT", "/api/https", `{"mode":"auto"}`, true); code != 401 {
		t.Fatalf("self-signed to Let's Encrypt without the password = %d", code)
	}
	if code, _, raw := c.do("PUT", "/api/https", `{"mode":"auto","password":"correct horse"}`, true); code != 200 {
		t.Fatalf("self-signed to Let's Encrypt: %d %s", code, raw)
	}
	// the certificate names the endpoint, so the endpoint cannot stop being a name
	if code, _, raw := c.do("PUT", "/api/settings", `{"endpoint":"203.0.113.10"}`, true); code != 400 || !strings.Contains(raw, "Let's Encrypt") {
		t.Fatalf("endpoint set to an address under Let's Encrypt: %d %s", code, raw)
	}
	if code, _, _ := c.do("PUT", "/api/settings", `{"endpoint":"vpn2.example.com"}`, true); code != 200 {
		t.Fatalf("endpoint set to another name = %d", code)
	}

	// the page is told the fingerprint to check where the self-signed certificate will answer,
	// and when a later change replaces that certificate
	fp := "AA:BB"
	srv.SelfFingerprint = func() string { return fp }
	srv.Sys.DashPublicBind, srv.BindAll = true, true
	c.do("PUT", "/api/https", `{"mode":"off","password":"correct horse"}`, true)
	_, m, raw = c.do("PUT", "/api/https", `{"mode":"auto"}`, true)
	if m["fingerprint"] != "AA:BB" || m["reopen"] == nil {
		t.Fatalf("no fingerprint for an address the self-signed certificate answers on: %s", raw)
	}
	srv.Sys.DashPublicBind, srv.BindAll = false, false
	c.do("POST", "/api/login", `{"password":"correct horse"}`, false)
	// a page on plain HTTP is not told about a certificate it never saw
	srv.AfterApply = func() error { fp = "CC:DD"; return nil }
	if _, m, raw := c.do("PUT", "/api/settings", `{"default_dns":"1.1.1.1"}`, true); m["cert_replaced"] != nil {
		t.Fatalf("certificate change reported to a page on plain HTTP: %s", raw)
	}
	srv.AfterApply, srv.SelfFingerprint = nil, nil
	if code, _, _ := c.do("PUT", "/api/https", `{"mode":"sometimes"}`, true); code != 400 {
		t.Fatalf("unknown mode = %d", code)
	}

	// which addresses serve HTTPS in which mode
	srv.Port = 8080
	at := func(local string) *http.Request {
		r := httptest.NewRequest("GET", "/", nil)
		return r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, net.Addr(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(local)))))
	}
	for _, tc := range []struct {
		local, mode string
		want        bool
	}{
		{"127.0.0.1:8080", "self", false}, // SSH tunnel or local proxy
		{"10.8.0.1:8080", "", false},
		{"10.8.0.1:8080", "self", true},
		{"10.8.0.1:8080", "auto", false}, // a public certificate cannot name a VPN address
		{"203.0.113.10:443", "auto", true},
		{"203.0.113.10:443", "self", true},
	} {
		if got := srv.servesTLS(at(tc.local), tc.mode); got != tc.want {
			t.Errorf("servesTLS(%s, %q) = %v", tc.local, tc.mode, got)
		}
	}
	srv.Sys.DashPublicBind = true // WGDASH_BIND=203.0.113.10:8080
	if !srv.servesTLS(at("203.0.113.10:8080"), "auto") || srv.servesTLS(at("203.0.113.10:8080"), "") {
		t.Error("a public WGDASH_BIND serves HTTPS whenever it is on")
	}
	srv.BindAll = true // WGDASH_BIND=0.0.0.0:8080: one listener for every address
	if !srv.servesTLS(at("10.8.0.1:8080"), "auto") || !srv.servesTLS(at("127.0.0.1:8080"), "self") {
		t.Error("a wildcard WGDASH_BIND serves HTTPS on the VPN and loopback addresses too")
	}
}

// A page that is itself served over HTTPS: what it is told when the certificate behind it
// changes, and when its address goes back to plain HTTP.
func TestHTTPSPageOverTLS(t *testing.T) {
	srv, st, _ := newTestServer(t)
	srv.Sys.DashPublicBind, srv.BindAll = true, true // WGDASH_BIND=0.0.0.0:8080
	ts := httptest.NewTLSServer(srv.Handler())
	t.Cleanup(ts.Close)
	// the dashboard opened by the endpoint name
	_, port, _ := net.SplitHostPort(ts.Listener.Addr().String())
	jar, _ := cookiejar.New(nil)
	tr := ts.Client().Transport.(*http.Transport).Clone()
	tr.TLSClientConfig.InsecureSkipVerify = true
	tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, ts.Listener.Addr().String())
	}
	c := &client{t: t, c: &http.Client{Jar: jar, Transport: tr}, url: "https://vpn.example.com:" + port}
	page, _ := url.Parse(c.url)
	if err := st.UpdateSettings(store.SettingsInput{Endpoint: new("vpn.example.com")}); err != nil {
		t.Fatal(err)
	}
	if err := st.SetTLS(store.TLSSelf, ""); err != nil {
		t.Fatal(err)
	}
	c.do("POST", "/api/login", `{"password":"correct horse"}`, false)

	// the self-signed certificate answers here: its replacement is this page's business
	fp, next := "AA:BB", "CC:DD"
	srv.SelfFingerprint = func() string { return fp }
	srv.AfterApply = func() error { fp = next; return nil }
	if _, m, raw := c.do("PUT", "/api/settings", `{"default_dns":"1.1.1.1"}`, true); m["cert_replaced"] != "CC:DD" {
		t.Fatalf("certificate replaced without telling the page: %s", raw)
	}
	if _, m, _ := c.do("PUT", "/api/settings", `{"default_dns":"9.9.9.9"}`, true); m["cert_replaced"] != nil {
		t.Fatal("certificate reported as replaced when it was not")
	}
	// with a Let's Encrypt certificate for this name, the self-signed one is not what the page sees
	if code, _, raw := c.do("PUT", "/api/https", `{"mode":"auto","password":"correct horse"}`, true); code != 200 {
		t.Fatalf("Let's Encrypt: %d %s", code, raw)
	}
	srv.HTTPS = func() *TLSInfo { return &TLSInfo{Mode: store.TLSAuto, Cert: &CertInfo{Issuer: "Let's Encrypt"}} }
	next = "EE:FF"
	if _, m, raw := c.do("PUT", "/api/settings", `{"default_dns":"1.1.1.1"}`, true); m["cert_replaced"] != nil {
		t.Fatalf("a page on the Let's Encrypt name was told its certificate changed: %s", raw)
	}
	srv.HTTPS = nil

	// HTTPS off: the Secure session cookie would block a sign-in over plain HTTP, so it goes
	if len(jar.Cookies(page)) == 0 {
		t.Fatal("no session cookie before the switch")
	}
	code, m, raw := c.do("PUT", "/api/https", `{"mode":"off","password":"correct horse"}`, true)
	if code != 200 || m["signed_out"] != true || m["reopen"] != "http://vpn.example.com:"+port {
		t.Fatalf("HTTPS off from an HTTPS page: %d %s", code, raw)
	}
	if left := jar.Cookies(page); len(left) != 0 {
		t.Fatalf("the Secure session cookie was left in the browser: %v", left)
	}
}

func TestSignInLimits(t *testing.T) {
	srv, _, _ := newTestServer(t)
	// one IPv6 customer cannot use a new address for every guess
	for i := range maxAttempts {
		if !srv.attempt(fmt.Sprintf("2001:db8:1:2::%x", i+1)) {
			t.Fatalf("attempt %d refused", i)
		}
	}
	if srv.attempt("2001:db8:1:2:ffff::1") {
		t.Fatal("another address of the same /64 got a fresh budget")
	}
	if !srv.attempt("2001:db8:1:3::1") {
		t.Fatal("a different /64 was refused")
	}
	srv.clearAttempts("2001:db8:1:2::9")
	if !srv.attempt("2001:db8:1:2::1") {
		t.Fatal("a successful sign-in did not clear the /64")
	}
	// many internet addresses together are bounded; the SSH tunnel and VPN peers are not
	srv.fails, srv.failsAll = map[string][]time.Time{}, nil
	n := 0
	for i := 0; i < 2*maxAttemptsAll; i++ {
		if srv.attempt(fmt.Sprintf("198.51.%d.%d", i/250, i%250+1)) {
			n++
		}
	}
	if n != maxAttemptsAll {
		t.Fatalf("%d attempts allowed from the internet, want %d", n, maxAttemptsAll)
	}
	if !srv.attempt("127.0.0.1") || !srv.attempt("10.8.0.2") {
		t.Fatal("the flood from the internet locked out the SSH tunnel or a VPN peer")
	}
	// the flood does not keep the admin out: not with a passkey or a password asked of a signed-in
	// admin, and not from an address they signed in from before
	if srv.attempt("192.0.2.1") {
		t.Fatal("an unknown address got past the shared limit")
	}
	if !srv.attemptOwn("192.0.2.2") {
		t.Fatal("the flood stopped a passkey sign-in")
	}
	srv.clearAttempts("192.0.2.3") // a sign-in succeeded from here
	if !srv.attempt("192.0.2.3") {
		t.Fatal("the flood locked out an address the admin signed in from before")
	}
	for range maxAttempts {
		srv.attempt("192.0.2.3")
	}
	if srv.attempt("192.0.2.3") {
		t.Fatal("a known address has no limit of its own")
	}

	// a flood of passkey challenges does not refuse the next one
	for i := 0; i < maxChallenges+10; i++ {
		if _, ok := srv.newChallenge("login"); !ok {
			t.Fatalf("challenge %d refused", i)
		}
	}
	if len(srv.challenges) > maxChallenges {
		t.Fatalf("%d challenges kept", len(srv.challenges))
	}
	if _, ok := srv.newChallenge("register"); !ok {
		t.Fatal("a signed-in admin could not add a passkey during the flood")
	}
}
