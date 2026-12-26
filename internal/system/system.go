// Package system applies rendered state to the host and reads live WireGuard status.
package system

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wgdash/wgdash/internal/render"
	"github.com/wgdash/wgdash/internal/store"
)

type System struct {
	RunDir   string
	DryRun   bool
	DashPort int // dashboard port, protected by the firewall in VPN-only mode
	// DashPublicBind and TLSEnv tell the host firewall where the dashboard must stay reachable.
	DashPublicBind bool
	TLSEnv         string // WGDASH_TLS: the built-in HTTPS until a choice is saved in the state
	mu             sync.Mutex
	refusalsOn     bool // WireGuard's kernel messages about refused handshakes were turned on
}

func New(runDir string, dryRun bool) *System { return &System{RunDir: runDir, DryRun: dryRun} }

func run(input string, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = err.Error()
		}
		return out.String(), fmt.Errorf("%s: %s", shellJoin(append([]string{name}, args...)), msg)
	}
	return out.String(), nil
}

func runv(argv []string) error { _, err := run("", argv[0], argv[1:]...); return err }

func shellJoin(argv []string) string {
	parts := make([]string, len(argv))
	for i, a := range argv {
		if a == "" || strings.ContainsAny(a, " \t\"'$<>|&;*?") {
			parts[i] = strconv.Quote(a)
		} else {
			parts[i] = a
		}
	}
	return strings.Join(parts, " ")
}

func (s *System) DetectWAN() string {
	if s.DryRun {
		return "eth0"
	}
	out, err := run("", "ip", "-j", "route", "get", "1.1.1.1")
	if err != nil {
		return ""
	}
	var r []struct {
		Dev string `json:"dev"`
	}
	if json.Unmarshal([]byte(out), &r) != nil || len(r) == 0 {
		return ""
	}
	return r[0].Dev
}

func (s *System) WAN(st *store.State) string {
	if st.Settings.WANIface != "" {
		return st.Settings.WANIface
	}
	return s.DetectWAN()
}

// WANAddrs returns the global addresses (with prefix length) on the WAN interface.
func (s *System) WANAddrs(wan string) []netip.Prefix { return s.wanAddrs(wan, true) }

// StableWANAddrs is WANAddrs without the temporary IPv6 addresses (privacy extensions), which
// change every day.
func (s *System) StableWANAddrs(wan string) []netip.Prefix { return s.wanAddrs(wan, false) }

func (s *System) wanAddrs(wan string, temporary bool) []netip.Prefix {
	if s.DryRun {
		return []netip.Prefix{netip.MustParsePrefix("203.0.113.10/24"), netip.MustParsePrefix("2001:db8:100::10/64")}
	}
	if wan == "" {
		return nil
	}
	out, err := run("", "ip", "-j", "addr", "show", "dev", wan, "scope", "global")
	if err != nil {
		return nil
	}
	var links []struct {
		AddrInfo []struct {
			Local     string `json:"local"`
			PrefixLen int    `json:"prefixlen"`
			Temporary bool   `json:"temporary"`
		} `json:"addr_info"`
	}
	_ = json.Unmarshal([]byte(out), &links)
	var res []netip.Prefix
	for _, l := range links {
		for _, a := range l.AddrInfo {
			if addr, err := netip.ParseAddr(a.Local); err == nil && (temporary || !a.Temporary) {
				res = append(res, netip.PrefixFrom(addr, a.PrefixLen))
			}
		}
	}
	return res
}

// ListeningPorts returns TCP/UDP ports the VPS itself serves on public/wildcard addresses.
// They stay on the VPS when its public IPv4 is forwarded to a peer (so SSH keeps working).
func (s *System) ListeningPorts(wanAddrs []netip.Prefix) (tcp, udp []string) {
	if s.DryRun {
		return []string{"22"}, nil
	}
	out, err := run("", "ss", "-Hltun")
	if err != nil {
		return []string{"22"}, nil // be safe: always keep SSH
	}
	public := map[string]bool{"*": true, "0.0.0.0": true, "[::]": true, "::": true}
	for _, p := range wanAddrs {
		public[p.Addr().String()] = true
		public["["+p.Addr().String()+"]"] = true
	}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		i := strings.LastIndex(f[4], ":")
		if i < 0 {
			continue
		}
		host, port := f[4][:i], f[4][i+1:]
		if h, _, ok := strings.Cut(host, "%"); ok { // 0.0.0.0%eth0
			host = h
		}
		if !public[host] {
			continue
		}
		switch f[0] {
		case "tcp":
			tcp = append(tcp, port)
		case "udp":
			udp = append(udp, port)
		}
	}
	return tcp, udp
}

// Env collects what render needs to know about the host.
func (s *System) Env(st *store.State) render.Env {
	wan := s.WAN(st)
	addrs := s.WANAddrs(wan)
	env := render.Env{WAN: wan, DashPort: s.DashPort, DashPublicBind: s.DashPublicBind, DashTLS: st.TLSMode(s.TLSEnv) != ""}
	if st.Settings.Host.Firewall {
		env.SSHPorts = s.SSHPorts()
	}
	for _, a := range addrs {
		if a.Addr().Is4() {
			env.WANAddr4 = a.Addr().String()
			break
		}
	}
	env.KeepTCP, env.KeepUDP = s.ListeningPorts(addrs)
	return env
}

// ------------------------------------------------------------------------- plan

type IfacePlan struct {
	Iface    string   `json:"iface"`
	Conf     string   `json:"conf"`
	Commands []string `json:"commands"`
}

type Plan struct {
	WAN        string      `json:"wan"`
	WANAddr4   string      `json:"wan_addr4"`
	KeepTCP    []string    `json:"keep_tcp"`
	KeepUDP    []string    `json:"keep_udp"`
	Interfaces []IfacePlan `json:"interfaces"`
	Routes     []string    `json:"routes"`
	Nft        string      `json:"nft"`
}

// BuildPlan returns everything Apply would do, with private keys redacted.
func (s *System) BuildPlan(st *store.State) Plan {
	env := s.Env(st)
	keepTCP, keepUDP := render.KeepPorts(st, env)
	p := Plan{WAN: env.WAN, WANAddr4: env.WANAddr4, KeepTCP: keepTCP, KeepUDP: keepUDP,
		Nft: render.NftRuleset(st, env), Routes: []string{}}
	for i := range st.Networks {
		n := &st.Networks[i]
		var lines []string
		for _, l := range strings.Split(render.ServerConf(st, n), "\n") {
			switch {
			case strings.HasPrefix(l, "PrivateKey"):
				l = "PrivateKey = <redacted>"
			case strings.HasPrefix(l, "PresharedKey"):
				l = "PresharedKey = <redacted>"
			}
			lines = append(lines, l)
		}
		var cmds []string
		for _, c := range render.IfaceCommands(n, s.confPath(n)) {
			cmds = append(cmds, shellJoin(c))
		}
		p.Interfaces = append(p.Interfaces, IfacePlan{Iface: n.Iface, Conf: strings.Join(lines, "\n"), Commands: cmds})
	}
	for _, c := range render.RouteCommands(st) {
		p.Routes = append(p.Routes, shellJoin(c))
	}
	return p
}

func (s *System) confPath(n *store.Network) string { return filepath.Join(s.RunDir, n.Iface+".conf") }

// ------------------------------------------------------------------------ apply

func (s *System) flushOurs() {
	for _, fam := range []string{"-4", "-6"} {
		_, _ = run("", "ip", fam, "route", "flush", "table", "all", "proto", render.RouteProto)
		out, err := run("", "ip", "-j", fam, "rule", "show")
		if err != nil {
			continue
		}
		var rules []struct {
			Priority int `json:"priority"`
		}
		_ = json.Unmarshal([]byte(out), &rules)
		for _, r := range rules {
			if r.Priority >= render.RulePrioBase && r.Priority < render.RulePrioBase+1000 {
				_, _ = run("", "ip", fam, "rule", "del", "priority", strconv.Itoa(r.Priority))
			}
		}
	}
}

func (s *System) managedIfaces() map[string]bool {
	res := map[string]bool{}
	out, err := run("", "ip", "-j", "-d", "link", "show", "type", "wireguard")
	if err != nil {
		return res
	}
	var links []struct {
		Name  string `json:"ifname"`
		Alias string `json:"ifalias"`
	}
	_ = json.Unmarshal([]byte(out), &links)
	for _, l := range links {
		if l.Alias == render.IfaceAlias {
			res[l.Name] = true
		}
	}
	return res
}

// isAbandoned reports whether iface is a WireGuard interface that was created but never set up.
// We leave one behind ourselves if we are stopped right after "ip link add", before marking it.
func isAbandoned(iface string) bool {
	link, err := run("", "ip", "-j", "-d", "address", "show", "dev", iface)
	if err != nil {
		return false
	}
	dump, err := run("", "wg", "show", iface, "dump")
	return err == nil && neverSetUp(link, dump)
}

// neverSetUp makes the call for isAbandoned. When in doubt it says no: somebody may be using it.
func neverSetUp(link, dump string) bool {
	// no private key, no public key, no port, no fwmark, and no peers on the lines below
	if strings.TrimSpace(dump) != "(none)\t(none)\t0\toff" {
		return false
	}
	var links []struct {
		Alias string            `json:"ifalias"`
		Flags []string          `json:"flags"`
		Addrs []json.RawMessage `json:"addr_info"`
		Info  struct {
			Kind string `json:"info_kind"`
		} `json:"linkinfo"`
	}
	if json.Unmarshal([]byte(link), &links) != nil || len(links) != 1 {
		return false
	}
	l := links[0]
	down := len(l.Flags) > 0 && !slices.Contains(l.Flags, "UP")
	return l.Info.Kind == "wireguard" && l.Alias == "" && down && len(l.Addrs) == 0
}

// Apply brings the host in line with st. It returns a list of errors (empty = ok).
func (s *System) Apply(st *store.State) []string {
	errs := []string{}
	if s.DryRun {
		return errs
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	add := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
	add(os.MkdirAll(s.RunDir, 0o700))
	env := s.Env(st)
	if env.WAN == "" {
		errs = append(errs, "could not detect WAN interface; set it in Settings (NAT egress disabled)")
	}
	desired := map[string]bool{}
	for _, n := range st.Networks {
		desired[n.Iface] = true
	}
	for name := range s.managedIfaces() {
		if !desired[name] {
			add(runv([]string{"ip", "link", "del", "dev", name}))
		}
	}
	existing := s.managedIfaces()
	for i := range st.Networks {
		n := &st.Networks[i]
		path := s.confPath(n)
		if err := os.WriteFile(path, []byte(render.ServerConf(st, n)), 0o600); err != nil {
			add(err)
			continue
		}
		// an existing interface that isn't ours (say, a wg-quick tunnel) stays as it is, unless it
		// was never set up: then nobody will miss it, and we carry on as if we had just created it
		if !existing[n.Iface] && !isAbandoned(n.Iface) {
			if err := runv([]string{"ip", "link", "add", "dev", n.Iface, "type", "wireguard"}); err != nil {
				errs = append(errs, fmt.Sprintf("%s: cannot create the interface – if an interface with this name already "+
					"exists it is not managed by wgdash and was left untouched; rename the network's interface or remove "+
					"the existing one (%v)", n.Iface, err))
				continue
			}
		}
		for _, c := range render.IfaceCommands(n, path) {
			add(runv(c))
		}
	}
	s.flushOurs()
	for _, c := range render.RouteCommands(st) {
		add(runv(c))
	}
	_, err := run(render.NftRuleset(st, env), "nft", "-f", "-")
	add(err)
	if st.Settings.Host.Harden {
		errs = append(errs, harden()...)
	}
	// the wireguard module is loaded once an interface exists
	if st.Settings.LogRefused && len(st.Networks) > 0 {
		add(s.SetRefusalLogging(true))
		s.refusalsOn = true
	} else if s.refusalsOn {
		s.stopRefusals()
	}
	return errs
}

// Teardown removes every interface, route, rule and nft table wgdash created.
func (s *System) Teardown() {
	if s.DryRun {
		return
	}
	for name := range s.managedIfaces() {
		_ = runv([]string{"ip", "link", "del", "dev", name})
	}
	s.flushOurs()
	_ = runv([]string{"nft", "delete", "table", "inet", "wgdash"})
	s.StopRefusalLogging()
}

// ----------------------------------------------------------------------- status

type PeerStatus struct {
	Iface     string `json:"iface"`
	Endpoint  string `json:"endpoint"`
	Handshake int64  `json:"handshake"`
	RX        int64  `json:"rx"`
	TX        int64  `json:"tx"`
}

// Status returns public key -> live stats from `wg show all dump` (empty if that fails).
func (s *System) Status() map[string]PeerStatus {
	res, _ := s.Dump()
	return res
}

// Dump is Status with the error, for callers that must tell "no peers" from "could not read".
func (s *System) Dump() (map[string]PeerStatus, error) {
	res := map[string]PeerStatus{}
	if s.DryRun {
		return res, nil
	}
	out, err := run("", "wg", "show", "all", "dump")
	if err != nil {
		return res, err
	}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(line, "\t")
		if len(f) != 9 { // iface pub psk endpoint allowed handshake rx tx keepalive
			continue
		}
		hs, _ := strconv.ParseInt(f[5], 10, 64)
		rx, _ := strconv.ParseInt(f[6], 10, 64)
		tx, _ := strconv.ParseInt(f[7], 10, 64)
		ep := f[3]
		if ep == "(none)" {
			ep = ""
		}
		res[f[1]] = PeerStatus{Iface: f[0], Endpoint: ep, Handshake: hs, RX: rx, TX: tx}
	}
	return res, nil
}
