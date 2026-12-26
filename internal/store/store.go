// Package store holds wgdash's persistent state: networks, peers, links and settings.
//
// State is one JSON document (default /var/lib/wgdash/state.json, mode 0600) because it
// contains private keys. Every mutation runs on a deep copy, the whole copy is validated,
// and only then is it swapped in and written atomically.
package store

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/scrypt"
)

// ValidationError is returned for bad user input (maps to HTTP 400).
type ValidationError struct{ Msg string }

func (e *ValidationError) Error() string { return e.Msg }

func verr(format string, a ...any) error { return &ValidationError{fmt.Sprintf(format, a...)} }

// ErrNotFound is returned when an id does not exist.
var ErrNotFound = errors.New("not found")

var ifaceRE = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_-]{0,14}$`)

const (
	EgressNAT  = "nat"
	EgressPeer = "peer"
	EgressNone = "none"

	RoutingFull   = "full"
	RoutingSplit  = "split"
	RoutingCustom = "custom"
)

type Settings struct {
	Endpoint   string `json:"endpoint"`
	WANIface   string `json:"wan_iface"`
	DefaultDNS string `json:"default_dns"`
	// KeepPorts are extra ports ("tcp/22", "udp/5000-5010") that stay on the VPS when its
	// public IPv4 is forwarded to a peer. Ports the VPS listens on are kept automatically.
	KeepPorts []string `json:"keep_ports"`
	AdminHash string   `json:"admin_hash,omitempty"`
	Secret    string   `json:"secret,omitempty"`
	// AccessAllow limits which client networks may reach the dashboard at all (empty = any).
	// Loopback is always allowed, so an SSH tunnel remains a way in.
	AccessAllow []string `json:"access_allow"`
	// DashboardAccess is where the dashboard listens besides WGDASH_BIND: "local" (nowhere
	// else), "vpn" (the VPN server addresses, reachable by connected peers only) or "public".
	DashboardAccess string `json:"dashboard_access"`
	// TLS is the built-in HTTPS chosen in the dashboard or with `wgdash https`: "off", "self"
	// (self-signed certificate) or "auto" (Let's Encrypt). Empty means nobody chose yet, and the
	// WGDASH_TLS environment variable decides.
	TLS string `json:"tls,omitempty"`
	// LogRefused turns on WireGuard's kernel messages about refused handshakes, so the
	// connection log can show them.
	LogRefused bool `json:"log_refused"`
	// ConnLogLimit is how many connection log events are kept; the oldest are overwritten
	// first. 0 means ConnLogDefault.
	ConnLogLimit int          `json:"connlog_limit,omitempty"`
	Auth         AuthSettings `json:"auth"`
	Host         HostSettings `json:"host"`
}

// HostSettings protect the VPS itself (not the VPN). They are never part of a backup: what is
// safe to close depends on the machine.
type HostSettings struct {
	// Firewall drops every new inbound connection to the VPS except: SSH, the WireGuard ports,
	// the dashboard where it is meant to be reachable, ping, and OpenPorts.
	Firewall bool `json:"firewall"`
	// OpenPorts are extra services reachable from the internet ("tcp/443", "udp/5000-5010").
	OpenPorts []string `json:"open_ports"`
	// SSHGuard limits how fast one address may open new SSH connections.
	SSHGuard bool `json:"ssh_guard"`
	// TrustVPN lets VPN peers reach every service on the VPS, not just the open ones.
	TrustVPN bool `json:"trust_vpn"`
	// Harden applies kernel network settings (no redirects, no source routing, SYN cookies, ...).
	Harden bool `json:"harden"`
}

const (
	AccessLocal  = "local"
	AccessVPN    = "vpn"
	AccessPublic = "public"
)

const (
	TLSOff  = "off"
	TLSSelf = "self"
	TLSAuto = "auto"
)

// TLSMode is the built-in HTTPS in effect: "" (off), "self" or "auto". The saved choice wins;
// env is the value of WGDASH_TLS, which only counts until a choice is saved.
func (st *State) TLSMode(env string) string {
	switch st.Settings.TLS {
	case TLSOff:
		return ""
	case TLSSelf, TLSAuto:
		return st.Settings.TLS
	}
	return env
}

// IsHostname reports whether s is a DNS name, which is what a public certificate needs.
func IsHostname(s string) bool {
	if _, err := netip.ParseAddr(s); err == nil {
		return false
	}
	return s != "" && isHost(s)
}

// Passkey is a registered WebAuthn credential. It only works on the host it was created on.
type Passkey struct {
	ID        string `json:"id"`         // base64url credential id
	Name      string `json:"name"`       // label chosen by the admin
	RPID      string `json:"rp_id"`      // hostname it belongs to
	PublicKey string `json:"public_key"` // base64 PKIX
	SignCount uint32 `json:"sign_count"`
	Created   int64  `json:"created"`
	LastUsed  int64  `json:"last_used"`
}

// AuthSettings holds the second factors. Nothing in here is ever sent to the browser as is.
type AuthSettings struct {
	TOTPSecret     string    `json:"totp_secret,omitempty"`     // set = two-factor codes are required
	TOTPLast       uint64    `json:"totp_last,omitempty"`       // last accepted time step (replay protection)
	RecoveryHashes []string  `json:"recovery_hashes,omitempty"` // unused one-time recovery codes
	Passkeys       []Passkey `json:"passkeys,omitempty"`
	// PasswordLoginDisabled turns password sign-in off: a passkey is then the only way in.
	PasswordLoginDisabled bool `json:"password_login_disabled,omitempty"`
}

type Network struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Iface      string `json:"iface"`
	Port       int    `json:"port"`
	CIDR       string `json:"cidr"`
	CIDR6      string `json:"cidr6"`
	MTU        int    `json:"mtu"`
	DNS        string `json:"dns"`
	Egress     string `json:"egress"`
	ExitPeerID string `json:"exit_peer_id"`
	Isolate    bool   `json:"isolate"`
	PrivateKey string `json:"private_key,omitempty"`
	PublicKey  string `json:"public_key"`
}

type Peer struct {
	ID               string   `json:"id"`
	NetworkID        string   `json:"network_id"`
	Name             string   `json:"name"`
	Routing          string   `json:"routing"`
	ClientAllowedIPs []string `json:"client_allowed_ips"`
	RoutedSubnets    []string `json:"routed_subnets"`
	Keepalive        int      `json:"keepalive"`
	Enabled          bool     `json:"enabled"`
	SiteNAT          bool     `json:"site_nat"`
	Notes            string   `json:"notes"`
	DNS              string   `json:"dns"`
	PublicKey        string   `json:"public_key"`
	PrivateKey       string   `json:"private_key,omitempty"`
	PSK              string   `json:"psk,omitempty"`
	Address          string   `json:"address"`
	Address6         string   `json:"address6"`
	Created          int64    `json:"created"`

	// NoInternet blocks internet-bound traffic from this peer (and its LAN) through the VPN.
	NoInternet bool `json:"no_internet"`
	// PublicIPv4 forwards a public IPv4 of the VPS 1:1 to this peer: "" (off), "auto" (primary
	// WAN address) or an address assigned to the WAN interface.
	PublicIPv4 string `json:"public_ipv4"`
	// PublicPrefixes are public prefixes (typically IPv6) routed to this peer without NAT.
	PublicPrefixes []string `json:"public_prefixes"`
}

type State struct {
	Version  int         `json:"version"`
	Settings Settings    `json:"settings"`
	Networks []Network   `json:"networks"`
	Peers    []Peer      `json:"peers"`
	Links    [][2]string `json:"links"`
	// OneWay links are {from, to}: from may open connections to to, which can only reply.
	OneWay [][2]string `json:"one_way"`
}

// Allows reports whether peers in network from may open connections to network to.
func (st *State) Allows(from, to string) bool {
	return slices.Contains(st.Links, [2]string{from, to}) || slices.Contains(st.Links, [2]string{to, from}) ||
		slices.Contains(st.OneWay, [2]string{from, to})
}

// ----------------------------------------------------------------------------- keys

func GenKey() (priv, pub string) {
	var k [32]byte
	if _, err := rand.Read(k[:]); err != nil {
		panic(err)
	}
	k[0] &= 248
	k[31] = (k[31] & 127) | 64
	p, err := curve25519.X25519(k[:], curve25519.Basepoint)
	if err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(k[:]), base64.StdEncoding.EncodeToString(p)
}

func GenPSK() string { return base64.StdEncoding.EncodeToString(randBytes(32)) }

func CheckPubKey(k string) (string, error) {
	k = strings.TrimSpace(k)
	b, err := base64.StdEncoding.DecodeString(k)
	if err != nil || len(b) != 32 {
		return "", verr("invalid WireGuard public key")
	}
	return k, nil
}

func randBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

func randID(prefix string, n int) string { return prefix + hex.EncodeToString(randBytes(n)) }

// ------------------------------------------------------------------------- passwords

func HashPassword(pw string) string {
	salt := randBytes(16)
	dk, _ := scrypt.Key([]byte(pw), salt, 1<<15, 8, 1, 32)
	return "scrypt$" + base64.StdEncoding.EncodeToString(salt) + "$" + base64.StdEncoding.EncodeToString(dk)
}

func VerifyPassword(pw, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 3 || parts[0] != "scrypt" {
		return false
	}
	salt, err1 := base64.StdEncoding.DecodeString(parts[1])
	want, err2 := base64.StdEncoding.DecodeString(parts[2])
	if err1 != nil || err2 != nil {
		return false
	}
	dk, err := scrypt.Key([]byte(pw), salt, 1<<15, 8, 1, len(want))
	return err == nil && subtle.ConstantTimeCompare(dk, want) == 1
}

// ----------------------------------------------------------------------- ip helpers

func ParsePrefix(s string, version int, field string) (netip.Prefix, error) {
	p, err := netip.ParsePrefix(strings.TrimSpace(s))
	if err != nil {
		// accept a bare address as a host route
		a, err2 := netip.ParseAddr(strings.TrimSpace(s))
		if err2 != nil {
			return netip.Prefix{}, verr("%s: %q is not a valid network", field, s)
		}
		p = netip.PrefixFrom(a, a.BitLen())
	}
	p = p.Masked()
	if version == 4 && !p.Addr().Is4() || version == 6 && !p.Addr().Is6() {
		return netip.Prefix{}, verr("%s: expected an IPv%d network", field, version)
	}
	return p, nil
}

// NormCIDRList accepts a comma/space separated string or a list and returns canonical prefixes.
func NormCIDRList(items []string, field string) ([]string, error) {
	out := []string{}
	for _, it := range items {
		for _, v := range strings.FieldsFunc(it, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' }) {
			p, err := ParsePrefix(v, 0, field)
			if err != nil {
				return nil, err
			}
			out = append(out, p.String())
		}
	}
	return out, nil
}

// AddrAdd returns a + n (n small, non-negative).
func AddrAdd(a netip.Addr, n uint64) netip.Addr {
	b := a.As16()
	for i := 15; i >= 0 && n > 0; i-- {
		sum := uint64(b[i]) + (n & 0xff)
		b[i] = byte(sum)
		n = (n >> 8) + (sum >> 8)
	}
	r := netip.AddrFrom16(b)
	if a.Is4() {
		return r.Unmap()
	}
	return r
}

// ServerAddr is the first host of a prefix (the VPS's address on that network).
func ServerAddr(cidr string) netip.Addr {
	p := netip.MustParsePrefix(cidr)
	return AddrAdd(p.Addr(), 1)
}

// --------------------------------------------------------------------------- store

type Store struct {
	path  string
	mu    sync.Mutex
	st    *State
	stamp fileStamp // state file as we last read or wrote it
}

// fileStamp identifies a version of the state file, to notice writes by another process
// (e.g. `wgdash set-password` while the server is running).
type fileStamp struct {
	mod  int64
	size int64
}

func (s *Store) stat() fileStamp {
	fi, err := os.Stat(s.path)
	if err != nil {
		return fileStamp{}
	}
	return fileStamp{fi.ModTime().UnixNano(), fi.Size()}
}

// refresh reloads the state if the file changed behind our back. Caller holds s.mu.
func (s *Store) refresh() {
	now := s.stat()
	if now == s.stamp || now == (fileStamp{}) {
		return
	}
	st, err := load(s.path)
	if err != nil {
		return // keep what we have; the next call tries again
	}
	s.st, s.stamp = st, now
}

func load(path string) (*State, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	st := &State{}
	if err := json.Unmarshal(b, st); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if st.Links == nil {
		st.Links = [][2]string{}
	}
	if st.OneWay == nil {
		st.OneWay = [][2]string{}
	}
	if st.Peers == nil {
		st.Peers = []Peer{}
	}
	for i := range st.Peers {
		p := &st.Peers[i]
		if p.ClientAllowedIPs == nil {
			p.ClientAllowedIPs = []string{}
		}
		if p.RoutedSubnets == nil {
			p.RoutedSubnets = []string{}
		}
		if p.PublicPrefixes == nil {
			p.PublicPrefixes = []string{}
		}
	}
	return st, nil
}

const (
	DefaultIface = "wg0"
	DefaultPort  = 51820
	DefaultCIDR  = "10.8.0.0/24"
)

func DefaultState() *State { return NewState(DefaultIface, DefaultPort, DefaultCIDR) }

// NewState is a fresh state whose first network uses the given interface, port and subnet.
func NewState(iface string, port int, cidr string) *State {
	priv, pub := GenKey()
	return &State{
		Version: 1,
		Settings: Settings{
			DefaultDNS: "1.1.1.1",
			Secret:     hex.EncodeToString(randBytes(32)),
		},
		Networks: []Network{{
			ID: randID("net-", 4), Name: "default", Iface: iface, Port: port,
			CIDR: cidr, MTU: 1420, Egress: EgressNAT,
			PrivateKey: priv, PublicKey: pub,
		}},
		Peers: []Peer{},
		Links: [][2]string{}, OneWay: [][2]string{},
	}
}

// Create writes a new state file. It refuses to replace an existing one.
func Create(path string, st *State) error {
	if _, err := os.Stat(path); err == nil {
		return fmt.Errorf("%s already exists", path)
	}
	if err := Validate(st); err != nil {
		return err
	}
	return (&Store{path: path}).write(st)
}

func Open(path string) (*Store, error) {
	s := &Store{path: path}
	stamp := s.stat()
	st, err := load(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		s.st = DefaultState()
		if err := s.write(s.st); err != nil {
			return nil, err
		}
	case err != nil:
		return nil, err
	default:
		s.st, s.stamp = st, stamp
	}
	return s, nil
}

func (s *Store) write(st *State) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return err
	}
	s.stamp = s.stat()
	return nil
}

// Snapshot returns a deep copy of the current state.
func (s *Store) Snapshot() *State {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refresh()
	return s.st.Clone()
}

func (st *State) Clone() *State {
	b, _ := json.Marshal(st)
	c := &State{}
	_ = json.Unmarshal(b, c)
	return c
}

// mutate applies fn to a copy, validates, persists, and swaps it in.
func (s *Store) mutate(fn func(st *State) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refresh()
	c := s.st.Clone()
	if err := fn(c); err != nil {
		return err
	}
	if err := Validate(c); err != nil {
		return err
	}
	if err := s.write(c); err != nil {
		return err
	}
	s.st = c
	return nil
}

func (st *State) Network(id string) *Network {
	for i := range st.Networks {
		if st.Networks[i].ID == id {
			return &st.Networks[i]
		}
	}
	return nil
}

func (st *State) Peer(id string) *Peer {
	for i := range st.Peers {
		if st.Peers[i].ID == id {
			return &st.Peers[i]
		}
	}
	return nil
}

// ------------------------------------------------------------------------ validate

var hostRE = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$`)

// checkText rejects control characters (newlines above all): names and notes end up in
// generated configs and scripts.
func checkText(s, field string, max int) error {
	if len(s) > max {
		return verr("%s too long", field)
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return verr("%s must not contain line breaks or control characters", field)
		}
	}
	return nil
}

func isHost(s string) bool {
	if a, err := netip.ParseAddr(s); err == nil {
		// a zone (fe80::1%eth0) may hold any text, line breaks included, and ends up in configs and scripts
		return a.Zone() == ""
	}
	return len(s) <= 253 && hostRE.MatchString(s)
}

// checkDNS accepts a comma separated list of addresses and search domains (wg-quick's DNS=).
func checkDNS(s, field string) error {
	if s == "" {
		return nil
	}
	for _, it := range strings.Split(s, ",") {
		if !isHost(strings.TrimSpace(it)) {
			return verr("%s: %q is not an IP address or domain", field, strings.TrimSpace(it))
		}
	}
	return nil
}

// Validate checks every invariant of a state. It is run on each candidate state.
func Validate(st *State) error {
	if e := st.Settings.Endpoint; e != "" && !isHost(e) {
		return verr("endpoint must be a hostname or IP address without a port")
	}
	if err := checkDNS(st.Settings.DefaultDNS, "default DNS"); err != nil {
		return err
	}
	switch st.Settings.DashboardAccess {
	case "":
		st.Settings.DashboardAccess = AccessLocal
	case AccessLocal, AccessVPN, AccessPublic:
	default:
		return verr("dashboard access must be local, vpn or public")
	}
	switch st.Settings.TLS {
	case "", TLSOff, TLSSelf, TLSAuto:
	default:
		return verr("HTTPS must be off, self or auto")
	}
	for i, a := range st.Settings.AccessAllow {
		p, err := ParsePrefix(a, 0, "allowed network")
		if err != nil {
			return err
		}
		st.Settings.AccessAllow[i] = p.String()
	}
	if st.Settings.Auth.PasswordLoginDisabled && len(st.Settings.Auth.Passkeys) == 0 {
		return verr("password sign-in can only be turned off while a passkey is registered")
	}
	for _, pk := range st.Settings.Auth.Passkeys {
		if err := checkText(pk.Name, "passkey name", 64); err != nil {
			return err
		}
	}
	ifaces, ports := map[string]string{}, map[int]string{}
	var nets []struct {
		name string
		p    netip.Prefix
	}
	for i := range st.Networks {
		n := &st.Networks[i]
		if strings.TrimSpace(n.Name) == "" {
			return verr("network name is required")
		}
		if err := checkText(n.Name, "network name", 64); err != nil {
			return err
		}
		if err := checkDNS(n.DNS, "network DNS"); err != nil {
			return err
		}
		if !ifaceRE.MatchString(n.Iface) {
			return verr("interface %q: 1-15 chars, letters/digits/_/-", n.Iface)
		}
		if o, ok := ifaces[n.Iface]; ok {
			return verr("interface %s already used by network %q", n.Iface, o)
		}
		ifaces[n.Iface] = n.Name
		if n.Port < 1 || n.Port > 65535 {
			return verr("port out of range")
		}
		if o, ok := ports[n.Port]; ok {
			return verr("port %d already used by network %q", n.Port, o)
		}
		ports[n.Port] = n.Name
		v4, err := ParsePrefix(n.CIDR, 4, "IPv4 subnet")
		if err != nil {
			return err
		}
		if v4.Bits() > 30 {
			return verr("IPv4 subnet must be /30 or larger")
		}
		n.CIDR = v4.String()
		prefixes := []netip.Prefix{v4}
		if n.CIDR6 != "" {
			v6, err := ParsePrefix(n.CIDR6, 6, "IPv6 subnet")
			if err != nil {
				return err
			}
			if v6.Bits() > 126 {
				return verr("IPv6 subnet must be /126 or larger")
			}
			// peers get the same host number in both families
			if 128-v6.Bits() < 32-v4.Bits() {
				return verr("IPv6 subnet %s is too small for %s – use at least a /%d", v6, v4, 96+v4.Bits())
			}
			n.CIDR6 = v6.String()
			prefixes = append(prefixes, v6)
		}
		for _, p := range prefixes {
			for _, o := range nets {
				if p.Overlaps(o.p) {
					return verr("subnet %s of %q overlaps network %q", p, n.Name, o.name)
				}
			}
		}
		for _, p := range prefixes {
			nets = append(nets, struct {
				name string
				p    netip.Prefix
			}{n.Name, p})
		}
		if n.MTU == 0 {
			n.MTU = 1420
		}
		if n.MTU < 1280 || n.MTU > 9000 {
			return verr("MTU must be between 1280 and 9000")
		}
		switch n.Egress {
		case EgressNAT, EgressNone:
			n.ExitPeerID = ""
		case EgressPeer:
			p := st.Peer(n.ExitPeerID)
			if p == nil {
				return verr("network %q: choose an exit peer", n.Name)
			}
			if p.NetworkID != n.ID {
				return verr("exit peer must belong to network %q", n.Name)
			}
		default:
			return verr("egress must be nat, peer or none")
		}
	}

	for _, kp := range st.Settings.KeepPorts {
		if err := checkKeepPort(kp); err != nil {
			return err
		}
	}
	for _, kp := range st.Settings.Host.OpenPorts {
		if err := checkKeepPort(kp); err != nil {
			return err
		}
	}

	type sub struct {
		owner string
		p     netip.Prefix
	}
	var subs []sub
	publicIPs := map[string]string{}
	addrs := map[string]string{}
	keys := map[string]string{}
	names := map[string]bool{}
	for i := range st.Peers {
		p := &st.Peers[i]
		if strings.TrimSpace(p.Name) == "" {
			return verr("peer name is required")
		}
		if err := checkText(p.Name, "peer name", 64); err != nil {
			return err
		}
		if err := checkText(p.Notes, "notes", 500); err != nil {
			return err
		}
		if err := checkDNS(p.DNS, "peer DNS"); err != nil {
			return err
		}
		n := st.Network(p.NetworkID)
		if n == nil {
			return verr("peer %q: network not found", p.Name)
		}
		if nk := p.NetworkID + "/" + strings.ToLower(p.Name); names[nk] {
			return verr("a peer named %q already exists in network %q", p.Name, n.Name)
		} else {
			names[nk] = true
		}
		switch p.Routing {
		case RoutingFull, RoutingSplit:
		case RoutingCustom:
			if len(p.ClientAllowedIPs) == 0 {
				return verr("custom routing needs at least one AllowedIPs entry")
			}
		default:
			return verr("routing must be full, split or custom")
		}
		if p.Keepalive < 0 || p.Keepalive > 3600 {
			return verr("keepalive must be 0-3600")
		}
		if _, err := CheckPubKey(p.PublicKey); err != nil {
			return err
		}
		k := p.NetworkID + "/" + p.PublicKey
		if o, ok := keys[k]; ok {
			return verr("public key already used by peer %q", o)
		}
		keys[k] = p.Name
		a, err := netip.ParseAddr(p.Address)
		if err != nil || !netip.MustParsePrefix(n.CIDR).Contains(a) || a == ServerAddr(n.CIDR) {
			return verr("peer %q: address %q is not a valid host in %s", p.Name, p.Address, n.CIDR)
		}
		if o, ok := addrs[p.Address]; ok {
			return verr("address %s already used by peer %q", p.Address, o)
		}
		addrs[p.Address] = p.Name
		if p.Address6 != "" {
			a6, err := netip.ParseAddr(p.Address6)
			if err != nil || n.CIDR6 == "" || !netip.MustParsePrefix(n.CIDR6).Contains(a6) {
				return verr("peer %q: IPv6 address %q is not in the network's IPv6 subnet", p.Name, p.Address6)
			}
		}
		for _, s := range p.RoutedSubnets {
			sp, err := ParsePrefix(s, 0, "routed subnet")
			if err != nil {
				return err
			}
			if sp.Bits() == 0 {
				return verr("routed subnets cannot be a default route – use an exit peer instead")
			}
			for _, o := range nets {
				if sp.Overlaps(o.p) {
					return verr("routed subnet %s overlaps network %q", sp, o.name)
				}
			}
			for _, o := range subs {
				if sp.Overlaps(o.p) {
					return verr("routed subnet %s overlaps a subnet of peer %q", sp, o.owner)
				}
			}
			subs = append(subs, sub{p.Name, sp})
		}
		for _, s := range p.PublicPrefixes {
			sp, err := ParsePrefix(s, 0, "public prefix")
			if err != nil {
				return err
			}
			if sp.Bits() == 0 {
				return verr("a public prefix cannot be a default route")
			}
			for _, o := range nets {
				if sp.Overlaps(o.p) {
					return verr("public prefix %s overlaps network %q", sp, o.name)
				}
			}
			for _, o := range subs {
				if sp.Overlaps(o.p) {
					return verr("public prefix %s overlaps a subnet of peer %q", sp, o.owner)
				}
			}
			subs = append(subs, sub{p.Name, sp})
		}
		if p.PublicIPv4 != "" && p.PublicIPv4 != "auto" {
			a, err := netip.ParseAddr(p.PublicIPv4)
			if err != nil || !a.Is4() {
				return verr("public IPv4 %q is not a valid IPv4 address", p.PublicIPv4)
			}
		}
		if p.PublicIPv4 != "" {
			if o, ok := publicIPs[p.PublicIPv4]; ok {
				return verr("the public IPv4 (%s) is already forwarded to peer %q", p.PublicIPv4, o)
			}
			publicIPs[p.PublicIPv4] = p.Name
		}
		if p.PublicIPv4 != "" || len(p.PublicPrefixes) > 0 {
			switch {
			case n.Egress != EgressNAT:
				return verr("peer %q: public IP passthrough needs a network with VPS NAT egress", p.Name)
			case p.Routing != RoutingFull:
				return verr("peer %q: public IP passthrough needs full-tunnel routing so replies return via the VPS", p.Name)
			case p.NoInternet:
				return verr("peer %q: public IP passthrough needs internet access", p.Name)
			case n.ExitPeerID == p.ID:
				return verr("peer %q: an exit node cannot also receive public IP passthrough", p.Name)
			}
		}
	}

	for _, l := range slices.Concat(st.Links, st.OneWay) {
		if st.Network(l[0]) == nil || st.Network(l[1]) == nil || l[0] == l[1] {
			return verr("invalid network link")
		}
	}
	return nil
}

var keepPortRE = regexp.MustCompile(`^(tcp|udp)/(\d{1,5})(?:-(\d{1,5}))?$`)

func checkKeepPort(s string) error {
	m := keepPortRE.FindStringSubmatch(s)
	if m == nil {
		return verr("port %q: use tcp/22 or udp/5000-5010", s)
	}
	lo, _ := strconv.Atoi(m[2])
	hi := lo
	if m[3] != "" {
		hi, _ = strconv.Atoi(m[3])
	}
	if lo < 1 || hi > 65535 || hi < lo {
		return verr("port %q: invalid range", s)
	}
	return nil
}

// ------------------------------------------------------------------------ allocate

func allocate(st *State, n *Network, skipPeer string) (string, string, error) {
	v4 := netip.MustParsePrefix(n.CIDR)
	used := map[netip.Addr]bool{ServerAddr(n.CIDR): true}
	for _, p := range st.Peers {
		if p.NetworkID == n.ID && p.ID != skipPeer && p.Address != "" {
			if a, err := netip.ParseAddr(p.Address); err == nil {
				used[a] = true
			}
		}
	}
	size := uint64(1) << (32 - v4.Bits())
	for off := uint64(1); off < size-1; off++ {
		a := AddrAdd(v4.Addr(), off)
		if used[a] {
			continue
		}
		a6 := ""
		if n.CIDR6 != "" {
			a6 = AddrAdd(netip.MustParsePrefix(n.CIDR6).Addr(), off).String()
		}
		return a.String(), a6, nil
	}
	return "", "", verr("network %q has no free addresses", n.Name)
}

// ------------------------------------------------------------------------ networks

// NetworkInput is the editable part of a network.
type NetworkInput struct {
	Name       string `json:"name"`
	Iface      string `json:"iface"`
	Port       int    `json:"port"`
	CIDR       string `json:"cidr"`
	CIDR6      string `json:"cidr6"`
	MTU        int    `json:"mtu"`
	DNS        string `json:"dns"`
	Egress     string `json:"egress"`
	ExitPeerID string `json:"exit_peer_id"`
	Isolate    bool   `json:"isolate"`
}

func (in NetworkInput) apply(n *Network) {
	n.Name, n.Iface, n.Port = strings.TrimSpace(in.Name), strings.TrimSpace(in.Iface), in.Port
	n.CIDR, n.CIDR6, n.MTU = strings.TrimSpace(in.CIDR), strings.TrimSpace(in.CIDR6), in.MTU
	n.DNS, n.Egress, n.ExitPeerID, n.Isolate = strings.TrimSpace(in.DNS), in.Egress, in.ExitPeerID, in.Isolate
	if n.Egress == "" {
		n.Egress = EgressNAT
	}
}

func (s *Store) AddNetwork(in NetworkInput) (id string, err error) {
	err = s.mutate(func(st *State) error {
		priv, pub := GenKey()
		n := Network{ID: randID("net-", 4), PrivateKey: priv, PublicKey: pub}
		in.apply(&n)
		if n.Egress == EgressPeer {
			return verr("add a peer to the network before making it the exit")
		}
		st.Networks = append(st.Networks, n)
		id = n.ID
		return nil
	})
	return
}

func (s *Store) UpdateNetwork(id string, in NetworkInput) error {
	return s.mutate(func(st *State) error {
		n := st.Network(id)
		if n == nil {
			return ErrNotFound
		}
		oldCIDR, oldCIDR6 := n.CIDR, n.CIDR6
		in.apply(n)
		v4, err := ParsePrefix(n.CIDR, 4, "IPv4 subnet")
		if err != nil {
			return err
		}
		n.CIDR = v4.String()
		if n.CIDR6 != "" {
			v6, err := ParsePrefix(n.CIDR6, 6, "IPv6 subnet")
			if err != nil {
				return err
			}
			n.CIDR6 = v6.String()
		}
		if n.CIDR == oldCIDR && n.CIDR6 != oldCIDR6 {
			// only the IPv6 subnet changed: keep every peer's IPv4 address (and host number)
			base := netip.MustParsePrefix(n.CIDR).Addr().As4()
			for i := range st.Peers {
				p := &st.Peers[i]
				if p.NetworkID != id {
					continue
				}
				p.Address6 = ""
				a, err := netip.ParseAddr(p.Address)
				if n.CIDR6 == "" || err != nil || !a.Is4() {
					continue
				}
				a4 := a.As4()
				off := binary.BigEndian.Uint32(a4[:]) - binary.BigEndian.Uint32(base[:])
				p.Address6 = AddrAdd(netip.MustParsePrefix(n.CIDR6).Addr(), uint64(off)).String()
			}
		} else if n.CIDR != oldCIDR {
			// renumber peers
			for i := range st.Peers {
				if st.Peers[i].NetworkID == id {
					st.Peers[i].Address, st.Peers[i].Address6 = "", ""
				}
			}
			for i := range st.Peers {
				if st.Peers[i].NetworkID == id {
					a, a6, err := allocate(st, n, st.Peers[i].ID)
					if err != nil {
						return err
					}
					st.Peers[i].Address, st.Peers[i].Address6 = a, a6
				}
			}
		}
		return nil
	})
}

func (s *Store) DeleteNetwork(id string) error {
	return s.mutate(func(st *State) error {
		if st.Network(id) == nil {
			return ErrNotFound
		}
		if len(st.Networks) == 1 {
			return verr("cannot delete the last network")
		}
		nets := st.Networks[:0]
		for _, n := range st.Networks {
			if n.ID != id {
				nets = append(nets, n)
			}
		}
		st.Networks = nets
		peers := st.Peers[:0]
		for _, p := range st.Peers {
			if p.NetworkID != id {
				peers = append(peers, p)
			}
		}
		st.Peers = peers
		gone := func(l [2]string) bool { return l[0] == id || l[1] == id }
		st.Links = slices.DeleteFunc(st.Links, gone)
		st.OneWay = slices.DeleteFunc(st.OneWay, gone)
		return nil
	})
}

// SetLinks replaces all links: links work both ways, oneWay are {from, to}. A one-way link in
// each direction is the same as an ordinary one and is stored as that.
func (s *Store) SetLinks(links, oneWay [][2]string) error {
	links, oneWay = slices.Clone(links), slices.Clone(oneWay)
	for _, l := range oneWay {
		if slices.Contains(oneWay, [2]string{l[1], l[0]}) {
			links = append(links, l)
		}
	}
	return s.mutate(func(st *State) error {
		seen := map[[2]string]bool{}
		st.Links, st.OneWay = [][2]string{}, [][2]string{}
		for _, l := range links {
			if l[0] > l[1] {
				l[0], l[1] = l[1], l[0]
			}
			if !seen[l] {
				seen[l] = true
				st.Links = append(st.Links, l)
			}
		}
		for _, l := range oneWay {
			if !st.Allows(l[0], l[1]) {
				st.OneWay = append(st.OneWay, l)
			}
		}
		return nil
	})
}

// --------------------------------------------------------------------------- peers

// PeerInput is the editable part of a peer. Nil pointer = leave unchanged (PATCH).
type PeerInput struct {
	Name             *string   `json:"name"`
	NetworkID        *string   `json:"network_id"`
	Routing          *string   `json:"routing"`
	ClientAllowedIPs *[]string `json:"client_allowed_ips"`
	RoutedSubnets    *[]string `json:"routed_subnets"`
	Keepalive        *int      `json:"keepalive"`
	Enabled          *bool     `json:"enabled"`
	SiteNAT          *bool     `json:"site_nat"`
	Notes            *string   `json:"notes"`
	DNS              *string   `json:"dns"`
	PublicKey        *string   `json:"public_key"` // create only: bring your own key
	NoInternet       *bool     `json:"no_internet"`
	PublicIPv4       *string   `json:"public_ipv4"`
	PublicPrefixes   *[]string `json:"public_prefixes"`
}

func (in PeerInput) apply(p *Peer) error {
	if in.Name != nil {
		p.Name = strings.TrimSpace(*in.Name)
		if len(p.Name) > 64 {
			return verr("name too long")
		}
	}
	if in.Routing != nil {
		p.Routing = *in.Routing
	}
	if in.ClientAllowedIPs != nil {
		l, err := NormCIDRList(*in.ClientAllowedIPs, "AllowedIPs")
		if err != nil {
			return err
		}
		p.ClientAllowedIPs = l
	}
	if in.RoutedSubnets != nil {
		l, err := NormCIDRList(*in.RoutedSubnets, "routed subnet")
		if err != nil {
			return err
		}
		p.RoutedSubnets = l
	}
	if in.Keepalive != nil {
		p.Keepalive = *in.Keepalive
	}
	if in.Enabled != nil {
		p.Enabled = *in.Enabled
	}
	if in.SiteNAT != nil {
		p.SiteNAT = *in.SiteNAT
	}
	if in.Notes != nil {
		p.Notes = strings.TrimSpace(*in.Notes)
		if len(p.Notes) > 500 {
			return verr("notes too long")
		}
	}
	if in.DNS != nil {
		p.DNS = strings.TrimSpace(*in.DNS)
	}
	if in.NoInternet != nil {
		p.NoInternet = *in.NoInternet
	}
	if in.PublicIPv4 != nil {
		p.PublicIPv4 = strings.TrimSpace(*in.PublicIPv4)
	}
	if in.PublicPrefixes != nil {
		l, err := NormCIDRList(*in.PublicPrefixes, "public prefix")
		if err != nil {
			return err
		}
		p.PublicPrefixes = l
	}
	return nil
}

func (s *Store) AddPeer(in PeerInput) (id string, err error) {
	err = s.mutate(func(st *State) error {
		p := Peer{ID: randID("peer-", 5), Routing: RoutingFull, Keepalive: 25, Enabled: true,
			SiteNAT: true, ClientAllowedIPs: []string{}, RoutedSubnets: []string{}, PublicPrefixes: []string{}, Created: time.Now().Unix()}
		if in.NetworkID == nil {
			return verr("network is required")
		}
		p.NetworkID = *in.NetworkID
		if err := in.apply(&p); err != nil {
			return err
		}
		if in.PublicKey != nil && strings.TrimSpace(*in.PublicKey) != "" {
			k, err := CheckPubKey(*in.PublicKey)
			if err != nil {
				return err
			}
			p.PublicKey = k
		} else {
			p.PrivateKey, p.PublicKey = GenKey()
		}
		p.PSK = GenPSK()
		n := st.Network(p.NetworkID)
		if n == nil {
			return verr("network not found")
		}
		a, a6, err := allocate(st, n, "")
		if err != nil {
			return err
		}
		p.Address, p.Address6 = a, a6
		st.Peers = append(st.Peers, p)
		id = p.ID
		return nil
	})
	return
}

func (s *Store) UpdatePeer(id string, in PeerInput) error {
	return s.mutate(func(st *State) error {
		p := st.Peer(id)
		if p == nil {
			return ErrNotFound
		}
		if err := in.apply(p); err != nil {
			return err
		}
		if in.NetworkID != nil && *in.NetworkID != p.NetworkID {
			for _, n := range st.Networks {
				if n.ExitPeerID == id {
					return verr("peer is the exit node of %q – change that network's egress first", n.Name)
				}
			}
			n := st.Network(*in.NetworkID)
			if n == nil {
				return verr("network not found")
			}
			p.NetworkID = n.ID
			a, a6, err := allocate(st, n, id)
			if err != nil {
				return err
			}
			p.Address, p.Address6 = a, a6
		}
		return nil
	})
}

func (s *Store) RotatePeerKeys(id string) error {
	return s.mutate(func(st *State) error {
		p := st.Peer(id)
		if p == nil {
			return ErrNotFound
		}
		p.PrivateKey, p.PublicKey = GenKey()
		p.PSK = GenPSK()
		return nil
	})
}

func (s *Store) DeletePeer(id string) error {
	return s.mutate(func(st *State) error {
		if st.Peer(id) == nil {
			return ErrNotFound
		}
		for _, n := range st.Networks {
			if n.ExitPeerID == id {
				return verr("peer is the exit node of %q – change that network's egress first", n.Name)
			}
		}
		peers := st.Peers[:0]
		for _, p := range st.Peers {
			if p.ID != id {
				peers = append(peers, p)
			}
		}
		st.Peers = peers
		return nil
	})
}

// ------------------------------------------------------------------------ settings

type SettingsInput struct {
	Endpoint   *string   `json:"endpoint"`
	WANIface   *string   `json:"wan_iface"`
	DefaultDNS *string   `json:"default_dns"`
	KeepPorts  *[]string `json:"keep_ports"`

	AccessAllow     *[]string `json:"access_allow"`
	DashboardAccess *string   `json:"dashboard_access"`
}

func (s *Store) UpdateSettings(in SettingsInput) error {
	return s.mutate(func(st *State) error {
		if in.Endpoint != nil {
			// accept a bracketed IPv6 literal; the port always comes from the network
			e := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(*in.Endpoint), "["), "]")
			// names copied from a DNS zone end in a dot, and not every client can cope with it
			e = strings.TrimSuffix(e, ".")
			// a Let's Encrypt certificate names the endpoint: without a name it could not be renewed,
			// and nothing would say so until it ran out
			if st.Settings.TLS == TLSAuto && e != st.Settings.Endpoint && !IsHostname(e) {
				return verr("HTTPS uses Let's Encrypt, which needs a hostname as the endpoint: switch HTTPS to self-signed first")
			}
			st.Settings.Endpoint = e
		}
		if in.WANIface != nil {
			v := strings.TrimSpace(*in.WANIface)
			if v != "" && !ifaceRE.MatchString(v) {
				return verr("invalid interface name")
			}
			st.Settings.WANIface = v
		}
		if in.DefaultDNS != nil {
			st.Settings.DefaultDNS = strings.TrimSpace(*in.DefaultDNS)
		}
		if in.AccessAllow != nil {
			l, err := NormCIDRList(*in.AccessAllow, "allowed network")
			if err != nil {
				return err
			}
			st.Settings.AccessAllow = l
		}
		if in.DashboardAccess != nil {
			st.Settings.DashboardAccess = *in.DashboardAccess
		}
		if in.KeepPorts != nil {
			st.Settings.KeepPorts = []string{}
			for _, it := range *in.KeepPorts {
				for _, v := range strings.FieldsFunc(strings.ToLower(it), func(r rune) bool { return r == ',' || r == ' ' || r == '\n' }) {
					st.Settings.KeepPorts = append(st.Settings.KeepPorts, v)
				}
			}
		}
		return nil
	})
}

// UpdateHost replaces the host protection settings.
func (s *Store) UpdateHost(in HostSettings) error {
	return s.mutate(func(st *State) error {
		ports := []string{}
		for _, it := range in.OpenPorts {
			ports = append(ports, strings.FieldsFunc(strings.ToLower(it), func(r rune) bool { return r == ',' || r == ' ' || r == '\n' })...)
		}
		slices.Sort(ports)
		in.OpenPorts = slices.Compact(ports)
		st.Settings.Host = in
		return nil
	})
}

// Connection log size: the default, and the range the dashboard accepts.
const (
	ConnLogDefault = 1000
	ConnLogMin     = 100
	ConnLogMax     = 10000 // the log file is rewritten whole on each save
)

// ConnLogSize is the number of connection log events to keep.
func (st *State) ConnLogSize() int {
	if st.Settings.ConnLogLimit <= 0 {
		return ConnLogDefault
	}
	return min(max(st.Settings.ConnLogLimit, ConnLogMin), ConnLogMax)
}

// SetConnLog changes the connection log options; a nil field stays as it is.
func (s *Store) SetConnLog(logRefused *bool, limit *int) error {
	if limit != nil && (*limit < ConnLogMin || *limit > ConnLogMax) {
		return verr("keep between %d and %d events", ConnLogMin, ConnLogMax)
	}
	return s.mutate(func(st *State) error {
		if logRefused != nil {
			st.Settings.LogRefused = *logRefused
		}
		if limit != nil {
			st.Settings.ConnLogLimit = *limit
		}
		return nil
	})
}

// SetTLS saves the built-in HTTPS choice: "off", "self" or "auto". env is WGDASH_TLS, for the
// checks only. Internet access is refused without HTTPS, and Let's Encrypt without a hostname.
func (s *Store) SetTLS(mode, env string) error {
	return s.mutate(func(st *State) error {
		switch mode {
		case TLSOff:
			if st.Settings.DashboardAccess == AccessPublic {
				return verr("dashboard access is set to Internet, which needs HTTPS: change the access first")
			}
		case TLSSelf:
		case TLSAuto:
			if !IsHostname(st.Settings.Endpoint) {
				return verr("Let's Encrypt needs a hostname: set the public endpoint to a DNS name that points to this server")
			}
		default:
			return verr("HTTPS must be off, self or auto")
		}
		st.Settings.TLS = mode
		return nil
	})
}

// RevertTLS puts back the saved HTTPS choice as it was before a change that could not be
// carried out. prev is what Settings.TLS held, "" (never chosen) included.
func (s *Store) RevertTLS(prev string) error {
	return s.mutate(func(st *State) error {
		st.Settings.TLS = prev
		return nil
	})
}

// SetDashboardAccess changes where the dashboard listens. env is WGDASH_TLS.
func (s *Store) SetDashboardAccess(access, env string) error {
	return s.mutate(func(st *State) error {
		if access == AccessPublic && st.TLSMode(env) == "" {
			return verr("Internet access needs HTTPS: turn HTTPS on first")
		}
		st.Settings.DashboardAccess = access
		return nil
	})
}

// SetFirewall turns the host firewall on or off (the way out from the VPS console).
func (s *Store) SetFirewall(on bool) error {
	return s.mutate(func(st *State) error {
		st.Settings.Host.Firewall = on
		return nil
	})
}

func (s *Store) SetPassword(pw string) error {
	if len(pw) < 8 {
		return verr("password must be at least 8 characters")
	}
	return s.mutate(func(st *State) error {
		st.Settings.AdminHash = HashPassword(pw)
		st.Settings.Secret = hex.EncodeToString(randBytes(32)) // invalidates sessions
		return nil
	})
}

// UpdateAuth changes the second-factor settings atomically (fn runs on a copy).
func (s *Store) UpdateAuth(fn func(a *AuthSettings) error) error {
	return s.mutate(func(st *State) error { return fn(&st.Settings.Auth) })
}

// RotateSecret invalidates every session ("sign out everywhere").
func (s *Store) RotateSecret() error {
	return s.mutate(func(st *State) error {
		st.Settings.Secret = hex.EncodeToString(randBytes(32))
		return nil
	})
}

// ResetLogin is the way back in from the VPS shell: it removes two-factor codes, passkeys and
// the access allowlist, re-enables password sign-in and signs everyone out. The password stays.
func (s *Store) ResetLogin() error {
	return s.mutate(func(st *State) error {
		st.Settings.Auth = AuthSettings{}
		st.Settings.AccessAllow = nil
		st.Settings.Secret = hex.EncodeToString(randBytes(32))
		return nil
	})
}
