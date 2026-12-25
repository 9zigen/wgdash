package main

import (
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"path/filepath"
	"testing"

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
	if got := l.desired(st.Snapshot()); len(got) != 1 || got["127.0.0.1:8080"] {
		t.Fatalf("local: %v", got)
	}
	if err := st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessVPN)}); err != nil {
		t.Fatal(err)
	}
	if got := l.desired(st.Snapshot()); len(got) != 2 || got["10.8.0.1:8080"] {
		t.Fatalf("vpn, no TLS: %v", got)
	}
	// public without HTTPS must not open a listener
	if err := st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessPublic)}); err != nil {
		t.Fatal(err)
	}
	if got := l.desired(st.Snapshot()); len(got) != 1 {
		t.Fatalf("public without TLS: %v", got)
	}

	// with a self-signed certificate: HTTPS everywhere except loopback
	l, st = testListeners(t, "127.0.0.1:8080", tlsSelf)
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessVPN)})
	if got := l.desired(st.Snapshot()); got["127.0.0.1:8080"] || !got["10.8.0.1:8080"] {
		t.Fatalf("vpn, self-signed: %v", got)
	}
	_ = st.UpdateSettings(store.SettingsInput{DashboardAccess: new(store.AccessPublic)})
	if got := l.desired(st.Snapshot()); !got[":443"] || got["127.0.0.1:8080"] {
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
