package main

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/9zigen/wgdash/internal/store"
	"github.com/9zigen/wgdash/internal/system"
)

func testListeners(t *testing.T, bind, tlsMode string) (*listeners, *store.Store) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	l, err := newListeners(http.NotFoundHandler(), st, system.New(dir, true), bind, tlsMode, dir)
	if err != nil {
		t.Fatal(err)
	}
	return l, st
}

func TestDesiredListeners(t *testing.T) {
	l, st := testListeners(t, "127.0.0.1:8080", tlsOff)
	if got := l.desired(st.Snapshot()); len(got) != 1 || got["127.0.0.1:8080"] != tlsOff {
		t.Fatalf("local: %v", got)
	}
	if err := st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessVPN)}); err != nil {
		t.Fatal(err)
	}
	if got := l.desired(st.Snapshot()); len(got) != 2 || got["10.8.0.1:8080"] != tlsOff {
		t.Fatalf("vpn, no TLS: %v", got)
	}
	// public without HTTPS must not open a listener
	if err := st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessPublic)}); err != nil {
		t.Fatal(err)
	}
	if got := l.desired(st.Snapshot()); len(got) != 1 {
		t.Fatalf("public without TLS: %v", got)
	}
	// the saved choice is followed at once, and beats WGDASH_TLS
	if err := st.SetTLS(store.TLSSelf, ""); err != nil {
		t.Fatal(err)
	}
	if got := l.desired(st.Snapshot()); got[":443"] != tlsSelf {
		t.Fatalf("self-signed chosen in the state: %v", got)
	}
	if err := st.SetTLS(store.TLSOff, ""); err == nil {
		t.Fatal("HTTPS turned off while access is Internet")
	}
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessVPN)})
	l.tlsEnv = tlsSelf
	if err := st.SetTLS(store.TLSOff, tlsSelf); err != nil {
		t.Fatal(err)
	}
	if got := l.desired(st.Snapshot()); got["10.8.0.1:8080"] != tlsOff {
		t.Fatalf("off chosen in the state, self in WGDASH_TLS: %v", got)
	}
	if err := st.SetDashboardAccess(store.AccessPublic, tlsSelf); err == nil {
		t.Fatal("Internet access allowed with HTTPS off")
	}
	// Let's Encrypt needs a name to put in the certificate
	if err := st.SetTLS(store.TLSAuto, ""); err == nil {
		t.Fatal("Let's Encrypt accepted without a hostname endpoint")
	}
	_ = st.UpdateSettings(store.SettingsInput{Endpoint: new("vpn.example.com")})
	if err := st.SetTLS(store.TLSAuto, ""); err != nil {
		t.Fatal(err)
	}
	_ = st.SetDashboardAccess(store.AccessPublic, "")
	// the VPN addresses stay plain: a public certificate cannot name them
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessPublic)})
	if got := l.desired(st.Snapshot()); got[":443"] != tlsAuto {
		t.Fatalf("Let's Encrypt: %v", got)
	}

	// with a self-signed certificate: HTTPS everywhere except loopback
	l, st = testListeners(t, "127.0.0.1:8080", tlsSelf)
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessVPN)})
	if got := l.desired(st.Snapshot()); got["127.0.0.1:8080"] != tlsOff || got["10.8.0.1:8080"] != tlsSelf {
		t.Fatalf("vpn, self-signed: %v", got)
	}
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessPublic)})
	if got := l.desired(st.Snapshot()); got[":443"] != tlsSelf || got["127.0.0.1:8080"] != tlsOff {
		t.Fatalf("public, self-signed: %v", got)
	}

	if _, err := newListeners(nil, st, nil, "127.0.0.1:8080", "yes", t.TempDir()); err == nil {
		t.Fatal("bad WGDASH_TLS value accepted")
	}
}

func TestSelfSignedCertificate(t *testing.T) {
	l, st := testListeners(t, "127.0.0.1:8080", tlsSelf)
	if err := st.UpdateSettings(store.SettingsInput{Endpoint: new("vpn.example.com")}); err != nil {
		t.Fatal(err)
	}
	if err := l.ensureSelfSigned(st.Snapshot()); err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(l.self.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"vpn.example.com", "localhost", "10.8.0.1", "203.0.113.10"} {
		if err := leaf.VerifyHostname(name); err != nil {
			t.Errorf("certificate does not cover %s: %v", name, err)
		}
	}
	fp1, err := certFingerprint(l.stateDir)
	if err != nil {
		t.Fatal(err)
	}

	// it is kept across restarts ...
	if err := l.ensureSelfSigned(st.Snapshot()); err != nil {
		t.Fatal(err)
	}
	if fp2, _ := certFingerprint(l.stateDir); fp2 != fp1 {
		t.Fatal("certificate regenerated although nothing changed")
	}
	// ... and replaced when the dashboard becomes reachable on a new address
	if _, err := st.AddNetwork(store.NetworkInput{Name: "b", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24"}); err != nil {
		t.Fatal(err)
	}
	if err := l.ensureSelfSigned(st.Snapshot()); err != nil {
		t.Fatal(err)
	}
	if fp3, _ := certFingerprint(l.stateDir); fp3 == fp1 {
		t.Fatal("certificate not renewed for the new VPN address")
	}

	// the key pair on disk is usable and private
	certFile, keyFile := certPaths(l.stateDir)
	if _, err := tls.LoadX509KeyPair(certFile, keyFile); err != nil {
		t.Fatal(err)
	}
}

func TestTrustedProxies(t *testing.T) {
	p, err := parseTrustedProxies("127.0.0.1, 10.0.0.0/8 ::1")
	if err != nil || len(p) != 3 || p[0].String() != "127.0.0.1/32" {
		t.Fatalf("%v %v", p, err)
	}
	if _, err := parseTrustedProxies("nginx"); err == nil {
		t.Fatal("hostname accepted as a proxy address")
	}
}

// One port answers HTTPS, and sends a plain HTTP request to HTTPS on the same address.
func TestHTTPAndHTTPSOnOnePort(t *testing.T) {
	l, st := testListeners(t, "127.0.0.1:8080", tlsSelf)
	l.mu.Lock()
	cfg, err := l.tlsConfig(st.Snapshot(), tlsSelf)
	l.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := newHTTPServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil {
			t.Error("the handler was reached without TLS")
		}
		_, _ = io.WriteString(w, "secure "+r.Proto)
	}))
	srv.TLSConfig = cfg
	go func() { _ = srv.Serve(newSplitListener(raw, cfg)) }()
	defer srv.Close()
	addr := raw.Addr().String()

	client := &http.Client{
		Transport:     &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Get("https://" + addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if string(body) != "secure HTTP/2.0" {
		t.Fatalf("HTTPS answer: %q", body)
	}

	res, err = client.Get("http://" + addr + "/peers?x=1")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if loc := res.Header.Get("Location"); res.StatusCode != http.StatusTemporaryRedirect || loc != "https://"+addr+"/peers?x=1" {
		t.Fatalf("plain HTTP: %d, Location %q", res.StatusCode, loc)
	}

	// a Host header cannot smuggle a second header or point the browser somewhere else
	for _, host := range []string{"evil.example/x", "a b", "a\tb", "user@evil.example", ""} {
		if plainHost(host) {
			t.Errorf("Host %q accepted for a redirect", host)
		}
	}
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(c, "GET //evil.example/ HTTP/1.1\r\nHost: "+addr+"\r\n\r\n")
	answer, _ := io.ReadAll(c)
	c.Close()
	if !strings.Contains(string(answer), "Location: https://"+addr+"/\r\n") {
		t.Fatalf("a path that starts with // must not leave the site:\n%s", answer)
	}

	// closing the server stops the accept loop too
	_ = srv.Close()
	if _, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		t.Fatal("still listening after Close")
	}
}

func TestHTTPSReport(t *testing.T) {
	l, st := testListeners(t, "127.0.0.1:8080", tlsOff)
	if info := tlsReport(l.stateDir, st.Snapshot(), ""); info.Mode != "" || info.Cert != nil {
		t.Fatalf("off: %+v", info)
	}
	if err := st.SetTLS(store.TLSSelf, ""); err != nil {
		t.Fatal(err)
	}
	if info := tlsReport(l.stateDir, st.Snapshot(), ""); info.Mode != tlsSelf || info.Cert != nil {
		t.Fatalf("self-signed, before the service made the certificate: %+v", info)
	}
	if err := l.ensureSelfSigned(st.Snapshot()); err != nil {
		t.Fatal(err)
	}
	info := tlsReport(l.stateDir, st.Snapshot(), "")
	fp, _ := certFingerprint(l.stateDir)
	if c := info.Cert; c == nil || !c.SelfSigned || c.Fingerprint != fp || !slices.Contains(c.Names, "10.8.0.1") ||
		time.Until(time.Unix(c.NotAfter, 0)) < 365*24*time.Hour {
		t.Fatalf("self-signed: %+v", info.Cert)
	}
	// WGDASH_TLS decides only until a choice is saved
	if err := st.SetTLS(store.TLSOff, tlsSelf); err != nil {
		t.Fatal(err)
	}
	if info := tlsReport(l.stateDir, st.Snapshot(), tlsSelf); info.Mode != "" {
		t.Fatalf("off saved, self in WGDASH_TLS: %+v", info)
	}
}

func TestDashboardURLs(t *testing.T) {
	t.Setenv("WGDASH_BIND", "127.0.0.1:8080")
	_, st := testListeners(t, "127.0.0.1:8080", tlsOff)
	_ = st.UpdateSettings(store.SettingsInput{Endpoint: new("vpn.example.com")})
	_ = st.SetTLS(store.TLSSelf, "")
	_ = st.SetDashboardAccess(store.AccessPublic, "")
	got := strings.Join(dashboardURLs(st.Snapshot(), ""), "\n")
	want := "http://127.0.0.1:8080  (this machine only: SSH tunnel or a local proxy)\n" +
		"https://vpn.example.com  (every address of this server)"
	if got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
	_ = st.SetDashboardAccess(store.AccessVPN, "")
	if got := dashboardURLs(st.Snapshot(), ""); len(got) != 2 || got[1] != "https://10.8.0.1:8080  (VPN peers only)" {
		t.Fatalf("vpn: %v", got)
	}
}

func TestServiceEnv(t *testing.T) {
	old := envFile
	defer func() { envFile = old }()
	envFile = filepath.Join(t.TempDir(), "wgdash")
	if err := os.WriteFile(envFile, []byte("WGDASH_BIND=0.0.0.0:8080\n# WGDASH_TLS=auto\nWGDASH_TLS=self\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WGDASH_TLS", "")
	if got := serviceEnv("WGDASH_TLS", ""); got != "self" {
		t.Fatalf("from the service's file: %q", got)
	}
	if got := serviceEnv("WGDASH_STATE", "/x"); got != "/x" {
		t.Fatalf("default: %q", got)
	}
	// the service does not see this shell's environment
	t.Setenv("WGDASH_TLS", "auto")
	if got := serviceEnv("WGDASH_TLS", ""); got != "self" {
		t.Fatalf("the service's file first: %q", got)
	}
	t.Setenv("WGDASH_BIND", "")
	t.Setenv("WGDASH_RUN_DIR", "/tmp/x")
	if got := serviceEnv("WGDASH_RUN_DIR", ""); got != "/tmp/x" {
		t.Fatalf("not in the file: %q", got)
	}
}

// Turning HTTPS on and off replaces the listener on the same address, without a restart.
func TestSwitchingHTTPSKeepsTheAddress(t *testing.T) {
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(free.Addr().String())
	free.Close()
	l, st := testListeners(t, "0.0.0.0:"+port, tlsOff)
	l.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "ok") })
	defer l.shutdown(t.Context())
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, DisableKeepAlives: true}}
	get := func(scheme string) error {
		res, err := client.Get(scheme + "://127.0.0.1:" + port + "/")
		if err != nil {
			return err
		}
		res.Body.Close()
		if res.Request.URL.Scheme != scheme || res.StatusCode != 200 {
			return fmt.Errorf("%s answered %d at %s", scheme, res.StatusCode, res.Request.URL)
		}
		return nil
	}
	for i, step := range []struct{ mode, scheme string }{{"", "http"}, {store.TLSSelf, "https"}, {store.TLSOff, "http"}, {store.TLSSelf, "https"}} {
		if step.mode != "" {
			if err := st.SetTLS(step.mode, ""); err != nil {
				t.Fatal(err)
			}
		}
		if err := l.reconcile(); err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
		if err := get(step.scheme); err != nil {
			t.Fatalf("step %d (%q): %v", i, step.mode, err)
		}
	}
	// with HTTPS on, a plain request is sent on to HTTPS and ends up answered
	res, err := client.Get("http://127.0.0.1:" + port + "/")
	if err != nil || res.Request.URL.Scheme != "https" {
		t.Fatalf("plain HTTP with HTTPS on: %v %v", res, err)
	}
	res.Body.Close()
}

// A change that cannot be completed leaves the dashboard where it answers.
func TestFailedHTTPSChangeKeepsTheOldListener(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can write to a read-only directory")
	}
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(free.Addr().String())
	free.Close()
	l, st := testListeners(t, "0.0.0.0:"+port, tlsOff)
	l.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "ok") })
	defer l.shutdown(t.Context())
	if err := l.reconcile(); err != nil {
		t.Fatal(err)
	}
	// the certificate cannot be written
	certs := filepath.Join(t.TempDir(), "ro")
	if err := os.Mkdir(certs, 0o500); err != nil {
		t.Fatal(err)
	}
	l.stateDir = certs
	if err := st.SetTLS(store.TLSSelf, ""); err != nil {
		t.Fatal(err)
	}
	if err := l.reconcile(); err == nil || !strings.Contains(err.Error(), "not changed") {
		t.Fatalf("reconcile without a writable certificate directory: %v", err)
	}
	res, err := (&http.Client{Timeout: 5 * time.Second}).Get("http://127.0.0.1:" + port + "/")
	if err != nil {
		t.Fatalf("the old listener is gone: %v", err)
	}
	res.Body.Close()
}

func TestWildcardBind(t *testing.T) {
	l, st := testListeners(t, "0.0.0.0:8080", tlsOff)
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessVPN)})
	if got := l.desired(st.Snapshot()); len(got) != 1 {
		t.Fatalf("the wildcard listener covers the VPN addresses: %v", got)
	}
	for addr, want := range map[string]bool{"0.0.0.0:8080": true, ":8080": true, "[::]:8080": true, "10.8.0.1:8080": false, "127.0.0.1:8080": false} {
		if isWildcardAddr(addr) != want {
			t.Errorf("isWildcardAddr(%s) = %v", addr, !want)
		}
	}
}

// When the certificate cannot be made, addresses that were turned off still close, and the
// service keeps the address that needs no certificate.
func TestCertificateFailureStillClosesListeners(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can write to a read-only directory")
	}
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	bind := free.Addr().String()
	free.Close()
	l, st := testListeners(t, bind, tlsOff)
	defer l.shutdown(t.Context())
	certs := filepath.Join(t.TempDir(), "ro")
	if err := os.Mkdir(certs, 0o500); err != nil {
		t.Fatal(err)
	}
	l.stateDir = certs
	_ = st.SetTLS(store.TLSSelf, "")
	_ = st.SetDashboardAccess(store.AccessVPN, "")
	// loopback needs no certificate: it starts, and that is enough for the service to stay up
	if err := l.reconcile(); err == nil {
		t.Fatal("the missing certificate was not reported")
	}
	if !l.serving(bind) {
		t.Fatal("WGDASH_BIND does not answer because another address could not get a certificate")
	}
	if l.selfFingerprint() != "" {
		t.Fatal("a fingerprint without a certificate")
	}
}

// The endpoint is renamed while a Let's Encrypt request runs: the request that ends is about a
// name nobody waits for, and the name wanted now is asked for next.
func TestObtainFollowsRename(t *testing.T) {
	l, st := testListeners(t, "127.0.0.1:8080", tlsAuto)
	// neither name is the endpoint, so the certificate client refuses both without asking anyone
	if err := st.UpdateSettings(store.SettingsInput{Endpoint: new("vpn.example.com")}); err != nil {
		t.Fatal(err)
	}
	l.acmeHost, l.acmeBusy = "new.invalid", true // what reconcile leaves after the rename
	l.obtain("old.invalid")
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.acmeBusy || !strings.Contains(l.acmeErr, "new.invalid") {
		t.Fatalf("after a rename: busy=%v, error %q", l.acmeBusy, l.acmeErr)
	}
}
