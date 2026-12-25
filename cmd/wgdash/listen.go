package main

// Where the dashboard listens, and with which certificate.
//
//   - WGDASH_BIND (default 127.0.0.1:8080) is always served. On loopback it is plain HTTP: that
//     is what an SSH tunnel or a local reverse proxy talks to.
//   - Dashboard access "vpn" adds the VPN server address of every network, on the same port.
//   - Dashboard access "public" adds :443 on all addresses, which requires built-in HTTPS.
//   - WGDASH_TLS=self serves HTTPS with a self-signed certificate on every non-loopback
//     listener; WGDASH_TLS=auto gets a Let's Encrypt certificate for the public listener.
//
// The set follows the settings: it is reconciled after every apply, without a restart.

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/acme/autocert"

	"github.com/9zigen/wgdash/internal/store"
	"github.com/9zigen/wgdash/internal/system"
)

const (
	tlsOff  = ""
	tlsSelf = "self"
	tlsAuto = "auto"
)

type listeners struct {
	handler  http.Handler
	st       *store.Store
	sys      *system.System
	bind     string // WGDASH_BIND
	port     string
	tlsMode  string
	stateDir string

	mu      sync.Mutex
	running map[string]*http.Server // key: "addr" or "addr+tls"
	logged  map[string]string       // last bind error per address, to log each problem once
	self    *tls.Certificate
	acme    *autocert.Manager
}

func newListeners(h http.Handler, st *store.Store, sys *system.System, bind, tlsMode, stateDir string) (*listeners, error) {
	_, port, err := net.SplitHostPort(bind)
	if err != nil {
		return nil, fmt.Errorf("WGDASH_BIND %q: %w", bind, err)
	}
	switch tlsMode {
	case tlsOff, tlsSelf, tlsAuto:
	default:
		return nil, fmt.Errorf("WGDASH_TLS must be auto, self or empty, not %q", tlsMode)
	}
	return &listeners{handler: h, st: st, sys: sys, bind: bind, port: port, tlsMode: tlsMode, stateDir: stateDir,
		running: map[string]*http.Server{}, logged: map[string]string{}}, nil
}

func isLoopbackAddr(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

// desired maps listen address -> serve TLS.
func (l *listeners) desired(st *store.State) map[string]bool {
	want := map[string]bool{l.bind: !isLoopbackAddr(l.bind) && l.tlsMode != tlsOff}
	switch st.Settings.DashboardAccess {
	case store.AccessVPN:
		for _, n := range st.Networks {
			want[net.JoinHostPort(store.ServerAddr(n.CIDR).String(), l.port)] = l.tlsMode == tlsSelf
			if n.CIDR6 != "" {
				want[net.JoinHostPort(store.ServerAddr(n.CIDR6).String(), l.port)] = l.tlsMode == tlsSelf
			}
		}
	case store.AccessPublic:
		if l.tlsMode == tlsOff {
			log.Print("dashboard access is set to public, but WGDASH_TLS is not set – not listening publicly")
		} else {
			want[":443"] = true
		}
	}
	return want
}

// reconcile starts and stops listeners so that they match the settings. Addresses that cannot
// be bound yet (a VPN address before its interface exists) are retried on the next call.
func (l *listeners) reconcile() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	st := l.st.Snapshot()
	want := l.desired(st)
	key := func(addr string, useTLS bool) string {
		if useTLS {
			return addr + "+tls"
		}
		return addr
	}
	keep := map[string]bool{}
	var baseErr error
	for addr, useTLS := range want {
		k := key(addr, useTLS)
		keep[k] = true
		if l.running[k] != nil {
			continue
		}
		srv := &http.Server{Handler: l.handler, ReadHeaderTimeout: 10 * time.Second}
		if useTLS {
			cfg, err := l.tlsConfig(st, addr)
			if err != nil {
				log.Printf("HTTPS on %s: %v", addr, err)
				continue
			}
			srv.TLSConfig = cfg
		}
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			if addr == l.bind {
				baseErr = err
			}
			if l.logged[addr] != err.Error() {
				l.logged[addr] = err.Error()
				log.Printf("cannot listen on %s yet: %v", addr, err)
			}
			continue
		}
		delete(l.logged, addr)
		l.running[k] = srv
		scheme := "http"
		if useTLS {
			scheme = "https"
		}
		log.Printf("listening on %s://%s", scheme, addr)
		go func() {
			var err error
			if useTLS {
				err = srv.ServeTLS(ln, "", "")
			} else {
				err = srv.Serve(ln)
			}
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("listener %s stopped: %v", addr, err)
			}
		}()
	}
	for k, srv := range l.running {
		if keep[k] {
			continue
		}
		delete(l.running, k)
		log.Printf("no longer listening on %s", strings.TrimSuffix(k, "+tls"))
		// asynchronously: the request that changed the setting may have arrived on this listener
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = srv.Shutdown(ctx)
		}()
	}
	return baseErr
}

func (l *listeners) shutdown(ctx context.Context) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, srv := range l.running {
		_ = srv.Shutdown(ctx)
		delete(l.running, k)
	}
}

func (l *listeners) tlsConfig(st *store.State, addr string) (*tls.Config, error) {
	if l.tlsMode == tlsAuto && addr == ":443" {
		if l.acme == nil {
			l.acme = &autocert.Manager{
				Prompt: autocert.AcceptTOS, // setting WGDASH_TLS=auto is the admin's agreement to the Let's Encrypt terms
				Cache:  autocert.DirCache(filepath.Join(l.stateDir, "acme")),
				HostPolicy: func(_ context.Context, host string) error {
					ep := l.st.Snapshot().Settings.Endpoint
					if _, err := netip.ParseAddr(ep); ep == "" || err == nil {
						return errors.New("set the public endpoint to a hostname to get a certificate")
					}
					if !strings.EqualFold(host, ep) {
						return fmt.Errorf("no certificate for %q (the endpoint is %q)", host, ep)
					}
					return nil
				},
			}
		}
		return l.acme.TLSConfig(), nil
	}
	if err := l.ensureSelfSigned(st); err != nil {
		return nil, err
	}
	return &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.self, nil
	}}, nil
}

// ------------------------------------------------------------------ self-signed certificate

func certPaths(stateDir string) (cert, key string) {
	return filepath.Join(stateDir, "tls-cert.pem"), filepath.Join(stateDir, "tls-key.pem")
}

// certNames lists every name and address the dashboard can be opened by.
func (l *listeners) certNames(st *store.State) (names []string, ips []net.IP) {
	names = []string{"localhost"}
	add := func(a netip.Addr) { ips = append(ips, net.IP(a.AsSlice())) }
	add(netip.MustParseAddr("127.0.0.1"))
	if ep := st.Settings.Endpoint; ep != "" {
		if a, err := netip.ParseAddr(ep); err == nil {
			add(a)
		} else {
			names = append(names, ep)
		}
	}
	for _, p := range l.sys.WANAddrs(l.sys.WAN(st)) {
		add(p.Addr())
	}
	for _, n := range st.Networks {
		add(store.ServerAddr(n.CIDR))
		if n.CIDR6 != "" {
			add(store.ServerAddr(n.CIDR6))
		}
	}
	return
}

// ensureSelfSigned loads the certificate, creating a new one when there is none, it is about
// to expire, or it does not cover an address the dashboard is now reachable on.
// The caller holds l.mu.
func (l *listeners) ensureSelfSigned(st *store.State) error {
	certFile, keyFile := certPaths(l.stateDir)
	names, ips := l.certNames(st)
	if c, err := tls.LoadX509KeyPair(certFile, keyFile); err == nil {
		if leaf, err := x509.ParseCertificate(c.Certificate[0]); err == nil && covers(leaf, names, ips) {
			l.self = &c
			return nil
		}
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	tmpl := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: "wgdash", Organization: []string{"wgdash self-signed"}},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(2, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true, DNSNames: names, IPAddresses: ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		return err
	}
	if err := os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
		return err
	}
	c, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return err
	}
	l.self = &c
	log.Printf("created a self-signed certificate, SHA-256 fingerprint %s (compare it in the browser warning, or run `wgdash tls-fingerprint`)", fingerprint(der))
	return nil
}

func covers(c *x509.Certificate, names []string, ips []net.IP) bool {
	if time.Until(c.NotAfter) < 30*24*time.Hour {
		return false
	}
	for _, n := range names {
		if c.VerifyHostname(n) != nil {
			return false
		}
	}
	for _, ip := range ips {
		if c.VerifyHostname(ip.String()) != nil {
			return false
		}
	}
	return true
}

func fingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	h := strings.ToUpper(hex.EncodeToString(sum[:]))
	var parts []string
	for i := 0; i < len(h); i += 2 {
		parts = append(parts, h[i:i+2])
	}
	return strings.Join(parts, ":")
}

// certFingerprint returns the fingerprint of the stored self-signed certificate.
func certFingerprint(stateDir string) (string, error) {
	certFile, _ := certPaths(stateDir)
	b, err := os.ReadFile(certFile)
	if err != nil {
		return "", err
	}
	block, _ := pem.Decode(b)
	if block == nil {
		return "", errors.New("no certificate in " + certFile)
	}
	return fingerprint(block.Bytes), nil
}

func parseTrustedProxies(v string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, f := range strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == ' ' }) {
		p, err := store.ParsePrefix(f, 0, "WGDASH_TRUSTED_PROXIES")
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, nil
}

func portNumber(port string) int {
	n, _ := strconv.Atoi(port)
	return n
}
