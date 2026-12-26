package main

// Where the dashboard listens, and with which certificate.
//
//   - WGDASH_BIND (default 127.0.0.1:8080) is always served. On loopback it is plain HTTP: that
//     is what an SSH tunnel or a local reverse proxy talks to.
//   - Dashboard access "vpn" adds the VPN server address of every network, on the same port.
//   - Dashboard access "public" adds :443 on all addresses, which requires built-in HTTPS.
//   - HTTPS "self" serves a self-signed certificate on every non-loopback listener; "auto" gets
//     a Let's Encrypt certificate for the endpoint hostname, used on the public listeners. The
//     mode is chosen in the dashboard or with `wgdash https`; WGDASH_TLS is the default.
//   - A listener that serves HTTPS answers plain HTTP on the same port with a redirect.
//
// The set follows the settings: it is reconciled after every apply, without a restart.

import (
	"bufio"
	"bytes"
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
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/acme/autocert"

	"github.com/wgdash/wgdash/internal/api"
	"github.com/wgdash/wgdash/internal/store"
	"github.com/wgdash/wgdash/internal/system"
)

// HTTPS modes in effect, and the certificate a listener serves.
const (
	tlsOff  = ""
	tlsSelf = store.TLSSelf
	tlsAuto = store.TLSAuto
)

type listeners struct {
	handler  http.Handler
	st       *store.Store
	sys      *system.System
	bind     string // WGDASH_BIND
	port     string
	tlsEnv   string // WGDASH_TLS: the mode until one is saved in the state
	stateDir string

	mu      sync.Mutex
	running map[string]*served // key: "addr", or "addr+self" / "addr+auto" for HTTPS
	logged  map[string]string  // last bind error per address, to log each problem once
	self    *tls.Certificate
	acme    *autocert.Manager
	// the last request for a Let's Encrypt certificate: for which name, still running, and why it failed
	acmeHost string
	acmeBusy bool
	acmeErr  string
	// acmeLive: port 443 is served in Let's Encrypt mode, the only place a certificate request can
	// be answered. Elsewhere a handshake must not start one: it could not succeed, and each
	// failure counts against the limit Let's Encrypt keeps per name.
	acmeLive atomic.Bool
}

// served is one listening address: the socket, and the server answering on it.
type served struct {
	srv *http.Server
	ln  net.Listener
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
	return &listeners{handler: h, st: st, sys: sys, bind: bind, port: port, tlsEnv: tlsMode, stateDir: stateDir,
		running: map[string]*served{}, logged: map[string]string{}}, nil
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

// isWildcardAddr reports whether addr listens on every address of the machine.
func isWildcardAddr(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	ip, err := netip.ParseAddr(host)
	return host == "" || err == nil && ip.IsUnspecified()
}

// desired maps listen address -> the certificate it serves: "" (plain HTTP), "self" or "auto".
func (l *listeners) desired(st *store.State) map[string]string {
	mode := st.TLSMode(l.tlsEnv)
	want := map[string]string{l.bind: tlsOff}
	if !isLoopbackAddr(l.bind) {
		want[l.bind] = mode
	}
	switch st.Settings.DashboardAccess {
	case store.AccessVPN:
		if isWildcardAddr(l.bind) {
			break // that listener answers on the VPN addresses already; a second one could not bind
		}
		// a public certificate cannot name a private address, and the tunnel is encrypted already
		vpn := tlsOff
		if mode == tlsSelf {
			vpn = tlsSelf
		}
		for _, n := range st.Networks {
			want[net.JoinHostPort(store.ServerAddr(n.CIDR).String(), l.port)] = vpn
			if n.CIDR6 != "" {
				want[net.JoinHostPort(store.ServerAddr(n.CIDR6).String(), l.port)] = vpn
			}
		}
	case store.AccessPublic:
		if mode == tlsOff {
			log.Print("dashboard access is set to Internet, but HTTPS is off – not listening publicly")
		} else {
			want[":443"] = mode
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
	key := func(addr, cert string) string {
		if cert != tlsOff {
			return addr + "+" + cert
		}
		return addr
	}
	keep := map[string]bool{}
	needCert := false
	for addr, cert := range want {
		keep[key(addr, cert)] = true
		needCert = needCert || cert != tlsOff
	}
	var failed []string
	// Before anything is closed: without a certificate an HTTPS listener cannot start, and the one
	// it replaces would be gone. Such an address keeps what it has, and the change is reported;
	// everything that needs no certificate still follows the settings, closing included.
	blocked := map[string]bool{}
	if needCert {
		if err := l.ensureSelfSigned(st); err != nil {
			for addr, cert := range want {
				if cert != tlsOff && l.running[key(addr, cert)] == nil {
					blocked[addr] = true
				}
			}
			if len(blocked) > 0 {
				failed = append(failed, fmt.Sprintf("HTTPS was not changed, the certificate could not be made: %v", err))
			} else {
				log.Printf("self-signed certificate: %v", err) // the listeners keep the one they have
			}
		}
	}
	// Stop what is no longer wanted first: turning HTTPS on or off replaces the listener on the
	// same address, and the new one can only bind once the old socket is closed.
	closed := map[string]bool{}
	for k, old := range l.running {
		addr, _, _ := strings.Cut(k, "+")
		if keep[k] || blocked[addr] {
			continue
		}
		delete(l.running, k)
		closed[addr] = true
		log.Printf("no longer listening on %s", addr)
		_ = old.ln.Close()
		// the rest asynchronously: the request that changed the setting may have arrived here,
		// and is answered before its connection goes
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = old.srv.Shutdown(ctx)
		}()
	}
	// WGDASH_BIND first, then in a fixed order: it is the address that must always answer
	addrs := make([]string, 0, len(want))
	for addr := range want {
		addrs = append(addrs, addr)
	}
	sort.Slice(addrs, func(i, j int) bool {
		if (addrs[i] == l.bind) != (addrs[j] == l.bind) {
			return addrs[i] == l.bind
		}
		return addrs[i] < addrs[j]
	})
	for _, addr := range addrs {
		cert := want[addr]
		k := key(addr, cert)
		useTLS := cert != tlsOff
		if l.running[k] != nil || blocked[addr] {
			continue
		}
		srv := newHTTPServer(l.handler)
		if useTLS {
			cfg, err := l.tlsConfig(st, cert)
			if err != nil {
				failed = append(failed, fmt.Sprintf("HTTPS on %s: %v", addr, err))
				continue
			}
			srv.TLSConfig = cfg
		}
		ln, err := net.Listen("tcp", addr)
		// an address that was just closed is free a moment later
		for i := 0; err != nil && closed[addr] && i < 20; i++ {
			time.Sleep(50 * time.Millisecond)
			ln, err = net.Listen("tcp", addr)
		}
		if err != nil {
			// a VPN address before its interface exists is expected, and retried at the next apply
			if addr == l.bind || closed[addr] {
				failed = append(failed, fmt.Sprintf("the dashboard does not answer on %s: %v", addr, err))
			}
			if l.logged[addr] != err.Error() {
				l.logged[addr] = err.Error()
				log.Printf("cannot listen on %s yet: %v", addr, err)
			}
			continue
		}
		delete(l.logged, addr)
		scheme := "http"
		if useTLS {
			scheme = "https"
		}
		log.Printf("listening on %s://%s", scheme, addr)
		if useTLS {
			ln = newSplitListener(ln, srv.TLSConfig)
		}
		l.running[k] = &served{srv: srv, ln: ln}
		go func() {
			if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
				log.Printf("listener %s stopped: %v", addr, err)
			}
		}()
	}
	// ask for the certificate now, so a problem shows in the dashboard and not in a browser error
	if host := strings.ToLower(st.Settings.Endpoint); want[":443"] == tlsAuto && l.running[":443+"+tlsAuto] != nil {
		if host != l.acmeHost && !l.sys.DryRun {
			// the name to get a certificate for; a request still running for another name asks for
			// this one when it ends
			l.acmeHost, l.acmeErr = host, ""
			if !l.acmeBusy {
				l.acmeBusy = true
				go l.obtain(host)
			}
		}
	} else {
		l.acmeHost, l.acmeErr = "", ""
	}
	l.acmeLive.Store(l.running[":443+"+tlsAuto] != nil)
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}

// newHTTPServer bounds how long a client may take over a request, so that connections nobody
// uses cannot pile up on an address that is open to the internet.
func newHTTPServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      5 * time.Minute, // the self-update downloads a release before it answers
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          log.New(quietTLS{}, "", 0),
	}
}

// quietTLS drops the server's complaints about failed TLS handshakes: on a public port they come
// from every scanner that passes by, and would bury the lines worth reading.
type quietTLS struct{}

func (quietTLS) Write(p []byte) (int, error) {
	if !bytes.Contains(p, []byte("TLS handshake error")) {
		log.Print(strings.TrimRight(string(p), "\n"))
	}
	return len(p), nil
}

// serving reports whether a listener answers on addr, with or without HTTPS.
func (l *listeners) serving(addr string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k := range l.running {
		if a, _, _ := strings.Cut(k, "+"); a == addr {
			return true
		}
	}
	return false
}

// selfFingerprint is the fingerprint of the self-signed certificate being served; "" when none is.
func (l *listeners) selfFingerprint() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.self == nil {
		return ""
	}
	for k := range l.running {
		if strings.Contains(k, "+") {
			return fingerprint(l.self.Certificate[0])
		}
	}
	return ""
}

// acmeRetry is how long after a failed request the next one is made. Let's Encrypt allows five
// failed validations per name and hour, so this stays under it.
const acmeRetry = 15 * time.Minute

// obtain requests the Let's Encrypt certificate for host and keeps the reason if that fails.
func (l *listeners) obtain(host string) {
	l.mu.Lock()
	m := l.acmeManager()
	l.mu.Unlock()
	// what a current browser offers, so the certificate requested is the one browsers will be served
	_, err := m.GetCertificate(&tls.ClientHelloInfo{
		ServerName:       host,
		SignatureSchemes: []tls.SignatureScheme{tls.ECDSAWithP256AndSHA256},
		SupportedCurves:  []tls.CurveID{tls.CurveP256},
		CipherSuites:     []uint16{tls.TLS_AES_128_GCM_SHA256, tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256},
	})
	msg := ""
	if err != nil {
		msg = err.Error()
		if hint := l.dnsHint(host); hint != "" {
			msg = hint
		}
		log.Printf("Let's Encrypt certificate for %s: %v", host, err)
	} else {
		log.Printf("Let's Encrypt certificate for %s is ready", host)
	}
	l.mu.Lock()
	// the endpoint was renamed, or port 443 closed, while this ran: the result is about a name
	// nobody waits for any more, and the name wanted now is asked for next
	if next := l.acmeHost; next != host {
		l.acmeBusy, l.acmeErr = next != "", ""
		l.mu.Unlock()
		if next != "" {
			l.obtain(next)
		}
		return
	}
	l.acmeBusy, l.acmeErr = false, msg
	l.mu.Unlock()
	if err != nil {
		// again later, for as long as this name is still the one to get a certificate for: the usual
		// cause is a DNS record that is fixed a few minutes after the first try
		time.AfterFunc(acmeRetry, func() {
			l.mu.Lock()
			again := l.acmeHost == host && !l.acmeBusy && l.acmeErr != "" && l.acmeLive.Load()
			if again {
				l.acmeBusy = true
			}
			l.mu.Unlock()
			if again {
				l.obtain(host)
			}
		})
	}
}

// dnsHint names the usual reason a certificate request fails: the hostname does not point here.
func (l *listeners) dnsHint(host string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return host + " does not resolve. Add a DNS record that points to this server."
	}
	st := l.st.Snapshot()
	var own []string
	for _, p := range l.sys.WANAddrs(l.sys.WAN(st)) {
		a := p.Addr().Unmap()
		if a.IsPrivate() || a.IsLinkLocalUnicast() {
			continue // behind the provider's NAT: the public address is not on this machine
		}
		for _, ip := range ips {
			if ip.Unmap() == a {
				return ""
			}
		}
		own = append(own, a.String())
	}
	if len(own) == 0 {
		return ""
	}
	return fmt.Sprintf("%s points to %s, not to this server (%s). Fix the DNS record: the request is repeated every 15 minutes.",
		host, ips[0].Unmap(), strings.Join(own, ", "))
}

// info describes the HTTPS in effect, for the dashboard.
func (l *listeners) info() *api.TLSInfo {
	st := l.st.Snapshot()
	info := tlsReport(l.stateDir, st, l.tlsEnv)
	l.mu.Lock()
	defer l.mu.Unlock()
	if info.Mode == tlsAuto {
		info.Pending, info.Error = l.acmeBusy, l.acmeErr
	}
	return info
}

// tlsReport reads the certificate of the HTTPS mode in effect from the state directory.
func tlsReport(stateDir string, st *store.State, env string) *api.TLSInfo {
	info := &api.TLSInfo{Mode: st.TLSMode(env)}
	switch info.Mode {
	case tlsSelf:
		certFile, _ := certPaths(stateDir)
		info.Cert = readCert(certFile)
	case tlsAuto:
		// the certificate client keeps one file per name: the key, then the certificate chain
		host := strings.ToLower(st.Settings.Endpoint)
		if store.IsHostname(host) {
			for _, f := range []string{host, host + "+rsa"} {
				if info.Cert = readCert(filepath.Join(stateDir, "acme", f)); info.Cert != nil {
					break
				}
			}
		}
	}
	return info
}

// readCert describes the first certificate in a PEM file; nil when there is none.
func readCert(file string) *api.CertInfo {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	for {
		var block *pem.Block
		if block, b = pem.Decode(b); block == nil {
			return nil
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		c, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil
		}
		names := append([]string{}, c.DNSNames...)
		for _, ip := range c.IPAddresses {
			names = append(names, ip.String())
		}
		issuer := c.Issuer.CommonName
		if o := c.Issuer.Organization; len(o) > 0 && o[0] != issuer {
			issuer = strings.TrimSpace(o[0] + " " + issuer)
		}
		return &api.CertInfo{Names: names, Issuer: issuer, NotAfter: c.NotAfter.Unix(),
			Fingerprint: fingerprint(block.Bytes), SelfSigned: bytes.Equal(c.RawIssuer, c.RawSubject)}
	}
}

// ------------------------------------------------------------------ HTTP and HTTPS on one port

// splitListener hands HTTPS connections to the server and answers plain HTTP ones itself, with a
// redirect to HTTPS on the same address. Without it a bookmark from before HTTPS was turned on
// shows an error page, and so does the dashboard that just turned it on.
type splitListener struct {
	net.Listener
	cfg   *tls.Config
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func newSplitListener(ln net.Listener, cfg *tls.Config) *splitListener {
	l := &splitListener{Listener: ln, cfg: cfg, conns: make(chan net.Conn), done: make(chan struct{})}
	go l.loop()
	return l
}

func (l *splitListener) loop() {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			select {
			case <-l.done:
				return
			case <-time.After(100 * time.Millisecond): // out of file descriptors, or similar: try again
				continue
			}
		}
		go l.sort(c)
	}
}

// sort looks at the first byte: a TLS connection starts with a handshake record (0x16).
func (l *splitListener) sort(c net.Conn) {
	var first [1]byte
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.ReadFull(c, first[:]); err != nil {
		_ = c.Close()
		return
	}
	_ = c.SetReadDeadline(time.Time{})
	pc := &prefixConn{Conn: c, r: io.MultiReader(bytes.NewReader(first[:]), c)}
	if first[0] != 0x16 {
		redirectToHTTPS(pc)
		return
	}
	select {
	case l.conns <- tls.Server(pc, l.cfg):
	case <-l.done:
		_ = c.Close()
	}
}

func (l *splitListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *splitListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return l.Listener.Close()
}

// prefixConn is a connection whose first byte was read already.
type prefixConn struct {
	net.Conn
	r io.Reader
}

func (c *prefixConn) Read(p []byte) (int, error) { return c.r.Read(p) }

// redirectToHTTPS answers one plain HTTP request with a redirect to the same address over HTTPS.
// The redirect is temporary: a browser must not remember it after HTTPS is turned off again.
func redirectToHTTPS(c net.Conn) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	req, err := http.ReadRequest(bufio.NewReader(io.LimitReader(c, 16<<10)))
	if err != nil || !plainHost(req.Host) {
		return
	}
	path := req.URL.RequestURI()
	if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") {
		path = "/"
	}
	_, _ = fmt.Fprintf(c, "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://%s%s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", req.Host, path)
}

// plainHost accepts a Host header made of a name or address and a port, and nothing that could
// start another header or another URL.
func plainHost(h string) bool {
	if h == "" || len(h) > 255 {
		return false
	}
	for _, r := range h {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune(".-:[]", r)
		if !ok {
			return false
		}
	}
	return true
}

func (l *listeners) shutdown(ctx context.Context) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, s := range l.running {
		_ = s.srv.Shutdown(ctx)
		delete(l.running, k)
	}
}

// acmeManager is the Let's Encrypt client. The caller holds l.mu.
func (l *listeners) acmeManager() *autocert.Manager {
	if l.acme == nil {
		l.acme = &autocert.Manager{
			Prompt: autocert.AcceptTOS, // choosing Let's Encrypt is the admin's agreement to its terms
			Cache:  autocert.DirCache(filepath.Join(l.stateDir, "acme")),
			HostPolicy: func(_ context.Context, host string) error {
				ep := l.st.Snapshot().Settings.Endpoint
				if !store.IsHostname(ep) {
					return errors.New("set the public endpoint to a hostname to get a certificate")
				}
				if !strings.EqualFold(host, ep) {
					return fmt.Errorf("no certificate for %q (the endpoint is %q)", host, ep)
				}
				return nil
			},
		}
	}
	return l.acme
}

// tlsConfig is the HTTPS setup for a listener that serves the given certificate ("self" or
// "auto"). The caller holds l.mu.
func (l *listeners) tlsConfig(st *store.State, cert string) (*tls.Config, error) {
	// also the answer when there is no Let's Encrypt certificate for the name asked for: the
	// dashboard opened by address, or before the certificate was issued
	if err := l.ensureSelfSigned(st); err != nil {
		return nil, err
	}
	selfSigned := func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.self, nil
	}
	if cert != tlsAuto {
		return &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"h2", "http/1.1"}, GetCertificate: selfSigned}, nil
	}
	cfg := l.acmeManager().TLSConfig()
	cfg.MinVersion = tls.VersionTLS12
	public := cfg.GetCertificate
	cfg.GetCertificate = func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		if l.acmeLive.Load() {
			if c, err := public(hello); err == nil {
				return c, nil
			}
		}
		return selfSigned(hello)
	}
	return cfg, nil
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
	// not the temporary IPv6 addresses a machine gives itself for a day: each new one would
	// replace the certificate, and every browser would have to accept it again
	for _, p := range l.sys.StableWANAddrs(l.sys.WAN(st)) {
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
	if l.self != nil {
		if leaf, err := x509.ParseCertificate(l.self.Certificate[0]); err == nil && covers(leaf, names, ips) {
			return nil
		}
	}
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
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	c, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return err
	}
	// each file is replaced in one step, so a crash in between leaves a pair that does not match
	// (and is made again at the next start) but never half a key
	if err := writeFileAtomic(keyFile, keyPEM, 0o600); err != nil {
		return err
	}
	if err := writeFileAtomic(certFile, certPEM, 0o644); err != nil {
		return err
	}
	l.self = &c
	log.Printf("created a self-signed certificate, SHA-256 fingerprint %s (compare it in the browser warning, or run `wgdash tls-fingerprint`)", fingerprint(der))
	return nil
}

func writeFileAtomic(name string, data []byte, perm os.FileMode) error {
	tmp := name + ".tmp"
	_ = os.Remove(tmp) // never write through something left there
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, name)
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
