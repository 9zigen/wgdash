// Package api serves the JSON API and the embedded React dashboard.
package api

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wgdash/wgdash/internal/connlog"
	"github.com/wgdash/wgdash/internal/render"
	"github.com/wgdash/wgdash/internal/store"
	"github.com/wgdash/wgdash/internal/system"
	"github.com/wgdash/wgdash/internal/update"
)

const (
	cookieName = "wgdash"
	sessionTTL = 12 * time.Hour
)

type Server struct {
	Store        *store.Store
	Sys          *system.System
	Static       fs.FS // built frontend (may be nil)
	SecureCookie bool
	Version      string
	Changelog    string          // compiled-in changelog, for release notes when update checks are off
	Updates      *update.Checker // nil when update checks are disabled

	mu        sync.Mutex
	lastApply ApplyResult
	fails     map[string][]time.Time
	failsAll  []time.Time          // sign-in attempts from internet addresses, all together
	known     map[string]time.Time // addresses a sign-in succeeded from, exempt from the shared limit

	applyMu sync.Mutex    // serialises snapshot+apply, so the newest state is applied last
	verify  chan struct{} // bounds concurrent password hashing (scrypt needs ~32 MB each)

	// access control (security.go)
	TrustedProxies []netip.Prefix  // reverse proxies whose X-Forwarded-For is believed
	TLSEnv         string          // WGDASH_TLS: the built-in HTTPS until a choice is saved in the state
	HTTPS          func() *TLSInfo // certificate in use and why there is none (nil = not known)
	// SelfFingerprint is the fingerprint of the self-signed certificate being served ("" = none).
	// When an apply replaces it, the page that asked is told: its browser trusts the old one only.
	SelfFingerprint func() string
	Port            int          // dashboard port, shown in the UI for VPN access
	SignInLogPath   string       // where the sign-in history is kept ("" = memory only)
	ConnLog         *connlog.Log // WireGuard connection log (nil = not kept)
	BindAll         bool         // WGDASH_BIND is a wildcard address: its listener covers the VPN addresses too
	// AfterApply is called after each apply: the listeners follow the settings. What it returns
	// is reported with the apply errors, because a listener that did not start is a way in lost.
	AfterApply    func() error
	signins       []SignIn
	challenges    map[string]challenge
	pendingTOTP   string
	pendingTOTPAt time.Time
}

type ApplyResult struct {
	Errors []string `json:"errors"`
	At     int64    `json:"at"`
}

func New(st *store.Store, sys *system.System, static fs.FS, secure bool) *Server {
	return &Server{Store: st, Sys: sys, Static: static, SecureCookie: secure,
		fails: map[string][]time.Time{}, lastApply: ApplyResult{Errors: []string{}},
		verify: make(chan struct{}, 2), challenges: map[string]challenge{}}
}

// tlsMode is the built-in HTTPS in effect: "" (off), "self" or "auto".
func (s *Server) tlsMode() string { return s.Store.Snapshot().TLSMode(s.TLSEnv) }

// ApplyNow pushes the current state to the host.
func (s *Server) ApplyNow() []string {
	errs, _ := s.apply()
	return errs
}

// apply is ApplyNow that also says, apart from the other errors, whether the dashboard's own
// listeners could follow the settings.
func (s *Server) apply() (errs []string, listenErr error) {
	s.applyMu.Lock()
	defer s.applyMu.Unlock()
	errs = s.Sys.Apply(s.Store.Snapshot())
	if s.AfterApply != nil {
		if listenErr = s.AfterApply(); listenErr != nil {
			errs = append(errs, listenErr.Error())
		}
	}
	s.mu.Lock()
	s.lastApply = ApplyResult{Errors: errs, At: time.Now().Unix()}
	s.mu.Unlock()
	for _, e := range errs {
		log.Printf("apply: %s", e)
	}
	return errs, listenErr
}

// ------------------------------------------------------------------ http plumbing

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var ve *store.ValidationError
	switch {
	case errors.As(err, &ve):
		writeJSON(w, 400, map[string]string{"detail": ve.Msg})
	case errors.Is(err, store.ErrNotFound):
		writeJSON(w, 404, map[string]string{"detail": "not found"})
	default:
		log.Printf("error: %v", err)
		writeJSON(w, 500, map[string]string{"detail": err.Error()})
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		writeJSON(w, 400, map[string]string{"detail": "invalid JSON: " + err.Error()})
		return false
	}
	return true
}

// trustedCert reports whether the address this request names is answered with a certificate
// browsers trust. Let's Encrypt covers only the endpoint name, and only once it has been issued;
// every other address, and that one until then, gets the self-signed certificate.
func (s *Server) trustedCert(r *http.Request) bool {
	st := s.Store.Snapshot()
	if st.TLSMode(s.TLSEnv) != store.TLSAuto || s.HTTPS == nil {
		return false
	}
	host := r.Host
	if h, _, err := net.SplitHostPort(r.Host); err == nil {
		host = h
	}
	if !strings.EqualFold(host, st.Settings.Endpoint) {
		return false
	}
	info := s.HTTPS()
	return info != nil && info.Cert != nil
}

func (s *Server) selfFingerprint() string {
	if s.SelfFingerprint == nil {
		return ""
	}
	return s.SelfFingerprint()
}

// result applies the new state and reports the outcome of a mutation.
func (s *Server) result(w http.ResponseWriter, r *http.Request, extra map[string]any) {
	certWas := s.selfFingerprint()
	errs := s.ApplyNow()
	out := map[string]any{"ok": len(errs) == 0, "apply_errors": errs}
	// A new network or endpoint has to be named in the self-signed certificate, so it is made
	// anew, and the browser that sent this request only trusts the old one. Its page says so
	// instead of failing on its next request.
	// Only where that certificate answers: a page on the Let's Encrypt name never saw it.
	if now := s.selfFingerprint(); certWas != "" && now != "" && now != certWas && r.TLS != nil && !s.trustedCert(r) {
		out["cert_replaced"] = now
	}
	for k, v := range extra {
		out[k] = v
	}
	writeJSON(w, 200, out)
}

// ------------------------------------------------------------------ auth

func (s *Server) sign(payload string) string {
	m := hmac.New(sha256.New, []byte(s.Store.Snapshot().Settings.Secret))
	m.Write([]byte(payload))
	return hex.EncodeToString(m.Sum(nil))
}

func (s *Server) makeToken() string {
	nonce := make([]byte, 8)
	_, _ = rand.Read(nonce)
	p := strconv.FormatInt(time.Now().Add(sessionTTL).Unix(), 10) + "." + hex.EncodeToString(nonce)
	return p + "." + s.sign(p)
}

func (s *Server) checkToken(tok string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return false
	}
	exp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || exp < time.Now().Unix() {
		return false
	}
	return hmac.Equal([]byte(parts[2]), []byte(s.sign(parts[0]+"."+parts[1])))
}

func (s *Server) setSession(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: s.makeToken(), Path: "/", MaxAge: int(sessionTTL.Seconds()),
		HttpOnly: true, Secure: s.SecureCookie || r.TLS != nil, SameSite: http.SameSiteStrictMode})
}

// auth wraps a handler: valid session required; mutations need the X-WGDash header (CSRF).
func (s *Server) auth(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(cookieName)
		if err != nil || !s.checkToken(c.Value) {
			writeJSON(w, 401, map[string]string{"detail": "not logged in"})
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Header.Get("X-WGDash") != "1" {
			writeJSON(w, 403, map[string]string{"detail": "missing X-WGDash header"})
			return
		}
		h(w, r)
	}
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
		SameSite: http.SameSiteStrictMode, Secure: s.SecureCookie || r.TLS != nil})
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ------------------------------------------------------------------ views

type NetworkView struct {
	store.Network
	ServerIP  string `json:"server_ip"`
	ServerIP6 string `json:"server_ip6"`
}

type PeerView struct {
	store.Peer
	HasPrivateKey             bool     `json:"has_private_key"`
	IsExit                    bool     `json:"is_exit"`
	EffectiveRouting          string   `json:"effective_routing"`
	Internet                  string   `json:"internet"`
	Reaches                   []string `json:"reaches"`
	PublicIPv4Resolved        string   `json:"public_ipv4_resolved"`
	ClientAllowedIPsEffective []string `json:"client_allowed_ips_effective"`
	ServerAllowedIPs          []string `json:"server_allowed_ips"`
}

type SettingsView struct {
	Endpoint    string   `json:"endpoint"`
	WANIface    string   `json:"wan_iface"`
	DefaultDNS  string   `json:"default_dns"`
	KeepPorts   []string `json:"keep_ports"`
	WANDetected string   `json:"wan_detected"`
	WANAddrs    []string `json:"wan_addrs"` // global addresses on WAN, with prefix length
	WANAddr4    string   `json:"wan_addr4"` // primary IPv4 ("auto" public IPv4)
	KeepTCP     []string `json:"keep_tcp"`  // effective ports kept on the VPS
	KeepUDP     []string `json:"keep_udp"`

	AccessAllow     []string `json:"access_allow"`
	DashboardAccess string   `json:"dashboard_access"`
	DashboardPort   int      `json:"dashboard_port"`
}

type StateView struct {
	Settings  SettingsView  `json:"settings"`
	Networks  []NetworkView `json:"networks"`
	Peers     []PeerView    `json:"peers"`
	Links     [][2]string   `json:"links"`
	OneWay    [][2]string   `json:"one_way"`
	LastApply ApplyResult   `json:"last_apply"`
	Warnings  []string      `json:"warnings"`
	DryRun    bool          `json:"dry_run"`
	Update    update.Info   `json:"update"`
}

func (s *Server) updateInfo() update.Info {
	if s.Updates == nil {
		return update.Info{Current: s.Version, CurrentNotes: update.Notes(s.Changelog, s.Version)}
	}
	return s.Updates.Info()
}

func (s *Server) stateView() StateView {
	st := s.Store.Snapshot()
	env := s.Sys.Env(st)
	wanAddrs := s.Sys.WANAddrs(env.WAN)
	keepTCP, keepUDP := render.KeepPorts(st, env)
	v := StateView{Links: st.Links, OneWay: st.OneWay, DryRun: s.Sys.DryRun, Update: s.updateInfo(), Networks: []NetworkView{}, Peers: []PeerView{},
		Warnings: warnings(st, env, wanAddrs),
		Settings: SettingsView{Endpoint: st.Settings.Endpoint, WANIface: st.Settings.WANIface,
			DefaultDNS: st.Settings.DefaultDNS, KeepPorts: st.Settings.KeepPorts, WANDetected: s.Sys.DetectWAN(),
			WANAddrs: []string{}, WANAddr4: env.WANAddr4, KeepTCP: keepTCP, KeepUDP: keepUDP}}
	if v.Settings.KeepPorts == nil {
		v.Settings.KeepPorts = []string{}
	}
	v.Settings.AccessAllow, v.Settings.DashboardPort = st.Settings.AccessAllow, s.Port
	if v.Settings.AccessAllow == nil {
		v.Settings.AccessAllow = []string{}
	}
	if v.Settings.DashboardAccess = st.Settings.DashboardAccess; v.Settings.DashboardAccess == "" {
		v.Settings.DashboardAccess = store.AccessLocal
	}
	for _, a := range wanAddrs {
		v.Settings.WANAddrs = append(v.Settings.WANAddrs, a.String())
	}
	for _, n := range st.Networks {
		nv := NetworkView{Network: n, ServerIP: store.ServerAddr(n.CIDR).String()}
		if n.CIDR6 != "" {
			nv.ServerIP6 = store.ServerAddr(n.CIDR6).String()
		}
		nv.PrivateKey = ""
		v.Networks = append(v.Networks, nv)
	}
	reaches := render.Reaches(st)
	for i := range st.Peers {
		p := &st.Peers[i]
		pv := PeerView{Peer: *p, HasPrivateKey: p.PrivateKey != "", IsExit: render.IsExit(st, p),
			EffectiveRouting: render.EffectiveRouting(st, p), Internet: render.Internet(st, p, env),
			Reaches: reaches[p.ID], PublicIPv4Resolved: render.PublicIPv4(p, env),
			ClientAllowedIPsEffective: render.ClientAllowedIPs(st, p), ServerAllowedIPs: render.ServerAllowedIPs(st, p)}
		pv.PrivateKey, pv.PSK = "", ""
		v.Peers = append(v.Peers, pv)
	}
	s.mu.Lock()
	v.LastApply = s.lastApply
	s.mu.Unlock()
	return v
}

// HostInfo is the host protection settings together with the audit.
type HostInfo struct {
	Settings store.HostSettings `json:"settings"`
	Host     system.HostView    `json:"host"`
}

func (s *Server) hostView() HostInfo {
	st := s.Store.Snapshot()
	v := HostInfo{Settings: st.Settings.Host, Host: s.Sys.Host(st)}
	if v.Settings.OpenPorts == nil {
		v.Settings.OpenPorts = []string{}
	}
	return v
}

// firewallCutsOff says why the host firewall described by st would drop new connections like
// the one r arrived on ("" = it would not). Loopback (an SSH tunnel, a local reverse proxy) is
// always let in.
func (s *Server) firewallCutsOff(r *http.Request, st *store.State) string {
	la, _ := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if la == nil {
		return ""
	}
	ap, err := netip.ParseAddrPort(la.String())
	if err != nil || ap.Addr().Unmap().IsLoopback() {
		return ""
	}
	port := strconv.Itoa(int(ap.Port()))
	env := s.Sys.Env(st)
	_, tcp, _ := render.HostOpenPorts(st, env)
	if slices.Contains(tcp, port) {
		return ""
	}
	// reached over the VPN: let in when the VPN is trusted or the dashboard is served to it
	for _, n := range st.Networks {
		for _, c := range []string{n.CIDR, n.CIDR6} {
			if pf, err := netip.ParsePrefix(c); err == nil && pf.Contains(ap.Addr().Unmap()) {
				if st.Settings.Host.TrustVPN || st.Settings.DashboardAccess == store.AccessVPN {
					return ""
				}
			}
		}
	}
	return "This firewall would close TCP port " + port + ", which you are using for the dashboard right now. " +
		"Add tcp/" + port + " to the open ports, or you would lock yourself out."
}

// warnings flags configurations that are valid but probably will not work as intended.
func warnings(st *store.State, env render.Env, wanAddrs []netip.Prefix) []string {
	out := []string{}
	for _, p := range st.Peers {
		if !p.Enabled {
			continue
		}
		switch {
		case p.PublicIPv4 == "auto" && env.WANAddr4 == "":
			out = append(out, fmt.Sprintf("%s: no IPv4 address found on the WAN interface to forward.", p.Name))
		case p.PublicIPv4 != "" && p.PublicIPv4 != "auto":
			found := false
			for _, a := range wanAddrs {
				found = found || a.Addr().String() == p.PublicIPv4
			}
			if !found {
				out = append(out, fmt.Sprintf("%s: %s is not assigned to the WAN interface %s.", p.Name, p.PublicIPv4, env.WAN))
			}
		}
		for _, pp := range p.PublicPrefixes {
			pf, err := netip.ParsePrefix(pp)
			if err != nil {
				continue
			}
			for _, a := range wanAddrs {
				if a.Masked().Overlaps(pf) {
					out = append(out, fmt.Sprintf("%s: %s is inside %s, which is on-link on %s. The provider will look up those "+
						"addresses with NDP, so traffic won't arrive unless you run an NDP proxy (e.g. ndppd) – ask your "+
						"provider for a separately routed prefix instead.", p.Name, pp, a.Masked(), env.WAN))
					break
				}
			}
		}
	}
	return out
}

// ------------------------------------------------------------------ handler

var fnameRE = regexp.MustCompile(`[^A-Za-z0-9_-]`)

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/login", s.login)
	mux.HandleFunc("POST /api/logout", s.logout)

	mux.HandleFunc("GET /api/state", s.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, s.stateView())
	}))
	mux.HandleFunc("GET /api/status", s.auth(func(w http.ResponseWriter, r *http.Request) {
		// seen: when the connection log last saw each peer, for after the kernel has forgotten
		seen := map[string]int64{}
		if s.ConnLog != nil {
			seen = s.ConnLog.LastSeen()
		}
		writeJSON(w, 200, map[string]any{"now": time.Now().Unix(), "peers": s.Sys.Status(), "seen": seen})
	}))
	mux.HandleFunc("GET /api/plan", s.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, s.Sys.BuildPlan(s.Store.Snapshot()))
	}))
	mux.HandleFunc("POST /api/apply", s.auth(func(w http.ResponseWriter, r *http.Request) { s.result(w, r, nil) }))

	// networks
	mux.HandleFunc("POST /api/networks", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in store.NetworkInput
		if !decode(w, r, &in) {
			return
		}
		id, err := s.Store.AddNetwork(in)
		if err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, map[string]any{"id": id})
	}))
	mux.HandleFunc("PUT /api/networks/{id}", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in store.NetworkInput
		if !decode(w, r, &in) {
			return
		}
		if err := s.Store.UpdateNetwork(r.PathValue("id"), in); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))
	mux.HandleFunc("DELETE /api/networks/{id}", s.auth(func(w http.ResponseWriter, r *http.Request) {
		if err := s.Store.DeleteNetwork(r.PathValue("id")); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))
	mux.HandleFunc("PUT /api/links", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Links  [][2]string `json:"links"`
			OneWay [][2]string `json:"one_way"`
		}
		if !decode(w, r, &in) {
			return
		}
		if err := s.Store.SetLinks(in.Links, in.OneWay); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))

	// peers
	mux.HandleFunc("POST /api/peers", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in store.PeerInput
		if !decode(w, r, &in) {
			return
		}
		id, err := s.Store.AddPeer(in)
		if err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, map[string]any{"id": id})
	}))
	mux.HandleFunc("PATCH /api/peers/{id}", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in store.PeerInput
		if !decode(w, r, &in) {
			return
		}
		in.PublicKey = nil
		if err := s.Store.UpdatePeer(r.PathValue("id"), in); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))
	mux.HandleFunc("POST /api/peers/{id}/rotate", s.auth(func(w http.ResponseWriter, r *http.Request) {
		if err := s.Store.RotatePeerKeys(r.PathValue("id")); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))
	mux.HandleFunc("DELETE /api/peers/{id}", s.auth(func(w http.ResponseWriter, r *http.Request) {
		if err := s.Store.DeletePeer(r.PathValue("id")); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))
	mux.HandleFunc("GET /api/peers/{id}/config", s.auth(func(w http.ResponseWriter, r *http.Request) {
		st := s.Store.Snapshot()
		p := st.Peer(r.PathValue("id"))
		if p == nil {
			writeErr(w, store.ErrNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Query().Get("download") == "1" {
			name := fnameRE.ReplaceAllString(p.Name, "_")
			if len(name) > 15 {
				name = name[:15]
			}
			if name == "" {
				name = "wg"
			}
			w.Header().Set("Content-Disposition", `attachment; filename="`+name+`.conf"`)
		}
		_, _ = w.Write([]byte(render.ClientConf(st, p, s.Sys.Env(st))))
	}))

	mux.HandleFunc("POST /api/peers/{id}/mikrotik", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var o render.MikroTikOpts
		if !decode(w, r, &o) {
			return
		}
		st := s.Store.Snapshot()
		p := st.Peer(r.PathValue("id"))
		if p == nil {
			writeErr(w, store.ErrNotFound)
			return
		}
		script, err := render.MikroTikScript(st, p, s.Sys.Env(st), o)
		if err != nil {
			writeErr(w, err)
			return
		}
		removal, _ := render.MikroTikRemoveScript(p, o)
		writeJSON(w, 200, map[string]string{"script": script, "removal": removal})
	}))

	mux.HandleFunc("POST /api/peers/{id}/linux", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var o render.LinuxOpts
		if !decode(w, r, &o) {
			return
		}
		st := s.Store.Snapshot()
		p := st.Peer(r.PathValue("id"))
		if p == nil {
			writeErr(w, store.ErrNotFound)
			return
		}
		script, removal, err := render.LinuxScripts(st, p, s.Sys.Env(st), o)
		if err != nil {
			writeErr(w, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, map[string]string{"script": script, "removal": removal})
	}))

	// settings
	mux.HandleFunc("PUT /api/settings", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in store.SettingsInput
		if !decode(w, r, &in) {
			return
		}
		// refuse changes that would cut off the person making them
		if in.AccessAllow != nil {
			list, err := store.NormCIDRList(*in.AccessAllow, "allowed network")
			if err != nil {
				writeErr(w, err)
				return
			}
			if ip, _ := s.clientAddr(r); !allowedBy(list, ip) {
				writeJSON(w, 400, map[string]string{"detail": "That list does not include your own address (" +
					ip.String() + "). Add it, or you would lock yourself out."})
				return
			}
		}
		if in.DashboardAccess != nil && *in.DashboardAccess == store.AccessPublic && s.tlsMode() == "" {
			writeJSON(w, 400, map[string]string{"detail": "Internet access needs HTTPS. Turn HTTPS on first, under Security."})
			return
		}
		if err := s.Store.UpdateSettings(in); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))
	// built-in HTTPS: off, a self-signed certificate or Let's Encrypt. The listeners follow without
	// a restart, so the answer says where to open the dashboard again when this address changes.
	mux.HandleFunc("PUT /api/https", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Mode     string `json:"mode"`
			Password string `json:"password"`
		}
		if !decode(w, r, &in) {
			return
		}
		was, saved := s.tlsMode(), s.Store.Snapshot().Settings.TLS
		// Taking encryption away from an address lets whoever borrowed this session read the
		// password off the wire the next time it is typed there, so it asks for the password, like
		// turning 2FA off does. Let's Encrypt in place of self-signed counts: the VPN addresses go
		// back to plain HTTP.
		downgrade := in.Mode == store.TLSOff || (was == store.TLSSelf && in.Mode == store.TLSAuto)
		if was != "" && downgrade && !s.reauth(w, r, in.Password) {
			return
		}
		before := s.servesTLS(r, was)
		if err := s.Store.SetTLS(in.Mode, s.TLSEnv); err != nil {
			writeErr(w, err)
			return
		}
		now := s.tlsMode()
		after := s.servesTLS(r, now)
		// Applied before anything else follows from the change. If the listeners cannot follow, the
		// choice goes back to what it was: nobody is signed out and nothing claims to be encrypted.
		errs, listenErr := s.apply()
		if listenErr != nil {
			if err := s.Store.RevertTLS(saved); err == nil {
				s.apply()
			}
			writeJSON(w, 500, map[string]string{"detail": "HTTPS stays as it was. " + listenErr.Error()})
			return
		}
		extra := map[string]any{"ok": len(errs) == 0, "apply_errors": errs}
		if after != before {
			scheme := "http"
			if after {
				scheme = "https"
			}
			extra["reopen"] = scheme + "://" + r.Host
		}
		// Sessions from before HTTPS travelled unencrypted and their cookies are still sent over
		// plain HTTP, so they end here. Only a page whose address stays on HTTP (localhost) keeps
		// its session; every other one signs in again over HTTPS and gets a cookie that is never
		// sent in the clear.
		if was == "" && now != "" {
			if err := s.Store.RotateSecret(); err != nil {
				writeErr(w, err)
				return
			}
			if !after {
				s.setSession(w, r)
			}
			extra["signed_out"] = after
		}
		// An address that goes back to plain HTTP: the session cookie was set over HTTPS and is
		// marked Secure, so the browser neither sends it there nor lets a sign-in over HTTP put
		// another in its place. It is removed now, while this answer still travels over HTTPS.
		if before && !after && r.TLS != nil {
			http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
				SameSite: http.SameSiteStrictMode, Secure: true})
			extra["signed_out"] = true
		}
		if s.HTTPS != nil {
			extra["https"] = s.HTTPS()
		}
		// The fingerprint to check at the new address, unless a certificate browsers trust answers
		// there: Let's Encrypt covers only the endpoint name, and only once it has been issued.
		// Every other address, and that one until then, gets the self-signed certificate.
		if after {
			if fp := s.selfFingerprint(); fp != "" && !s.trustedCert(r) {
				extra["fingerprint"] = fp
			}
		}
		writeJSON(w, 200, extra)
	}))
	// host protection: firewall, SSH guard, kernel hardening and the audit
	mux.HandleFunc("GET /api/host", s.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, s.hostView())
	}))
	mux.HandleFunc("PUT /api/host", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
			store.HostSettings
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		if in.Firewall {
			// refuse a firewall that would cut off the connection this request came in on
			st := s.Store.Snapshot()
			st.Settings.Host = in.HostSettings
			if msg := s.firewallCutsOff(r, st); msg != "" {
				writeJSON(w, 400, map[string]string{"detail": msg})
				return
			}
		}
		if err := s.Store.UpdateHost(in.HostSettings); err != nil {
			writeErr(w, err)
			return
		}
		errs := s.ApplyNow()
		v := s.hostView()
		writeJSON(w, 200, map[string]any{"ok": true, "apply_errors": errs, "settings": v.Settings, "host": v.Host})
	}))
	mux.HandleFunc("POST /api/password", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Current string `json:"current"`
			New     string `json:"new"`
		}
		if !decode(w, r, &in) {
			return
		}
		if !store.VerifyPassword(in.Current, s.Store.Snapshot().Settings.AdminHash) {
			writeJSON(w, 401, map[string]string{"detail": "current password is wrong"})
			return
		}
		if err := s.Store.SetPassword(in.New); err != nil {
			writeErr(w, err)
			return
		}
		s.setSession(w, r)
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))

	s.securityRoutes(mux)
	s.connlogRoutes(mux)

	// backup and restore: both need the password again, the file holds every private key
	mux.HandleFunc("POST /api/backup", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password   string `json:"password"`
			Passphrase string `json:"passphrase"`
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		data, err := store.EncodeBackup(s.Store.Export(), s.Version, in.Passphrase)
		if err != nil {
			writeErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(data)
	}))
	mux.HandleFunc("POST /api/restore", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password   string          `json:"password"`
			Passphrase string          `json:"passphrase"`
			Backup     json.RawMessage `json:"backup"`
		}
		r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			writeJSON(w, 400, map[string]string{"detail": "The file could not be read: " + err.Error()})
			return
		}
		if !s.reauth(w, r, in.Password) {
			return
		}
		st, err := store.DecodeBackup(in.Backup, in.Passphrase)
		if err != nil {
			writeErr(w, err)
			return
		}
		if err := s.Store.Restore(st); err != nil {
			writeErr(w, err)
			return
		}
		s.result(w, r, nil)
	}))

	mux.HandleFunc("POST /api/update/check", s.auth(func(w http.ResponseWriter, r *http.Request) {
		if s.Updates == nil {
			writeJSON(w, 400, map[string]string{"detail": "update checks are disabled (WGDASH_UPDATE_CHECK=0)"})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		writeJSON(w, 200, s.Updates.Check(ctx))
	}))

	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 404, map[string]string{"detail": "not found"})
	})
	mux.Handle("/", s.spa())
	return s.guard(s.securityHeaders(mux))
}

func (s *Server) securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS != nil && s.tlsMode() == store.TLSAuto {
			// A day, not months: HTTPS can be switched off here with one click, and a browser that
			// remembers this then refuses plain HTTP on every port of this name until it expires.
			w.Header().Set("Strict-Transport-Security", "max-age=86400")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy",
			"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'")
		h.ServeHTTP(w, r)
	})
}
