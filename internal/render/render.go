// Package render turns state into WireGuard configs, an nftables ruleset and ip commands.
// It never touches the system, so it is easy to test and to preview in the dashboard.
//
// Routing model:
//   - Each network is one WireGuard interface with its own subnet (v4 + optional v6).
//   - Egress decides where a network's internet-bound traffic goes:
//     nat  – masqueraded out of the VPS WAN interface
//     peer – policy-routed into the tunnel to an exit peer (which gets AllowedIPs 0.0.0.0/0)
//     none – dropped (private mesh only)
//   - Links allow forwarding between two networks, in both directions or only one. One way is
//     a firewall matter: both sides get the routes, or replies would have nowhere to go.
//   - A peer can advertise routed subnets (site-to-site). The VPS routes them into the
//     tunnel and every network that can reach the peer's network gets them in split mode.
//   - A peer can have internet blocked (NoInternet) independently of its network.
//   - A peer can receive the VPS's public IPv4 (1:1 DNAT of every port the VPS itself does not
//     use, SNAT of its outbound traffic to that address) and routed public prefixes (no NAT,
//     inbound allowed) – a fully transparent "static IP" for e.g. a home router.
//   - New connections from the internet into the VPN are dropped unless they target a
//     forwarded public IPv4 or a routed public prefix.
//   - Isolate blocks traffic between a network's peers, and to the LANs behind them. A public prefix
//     behind a peer stays reachable, as it is from the internet.
package render

import (
	"fmt"
	"net/netip"
	"slices"
	"strconv"
	"strings"

	"github.com/wgdash/wgdash/internal/store"
)

const (
	RouteProto   = "177" // tag on every route we install, so we only flush ours
	RulePrioBase = 20000 // ip rule priorities 20000..20999 belong to wgdash
	TableBase    = 51800 // routing tables for exit-peer egress
	IfaceAlias   = "wgdash-managed"
)

// Env is what render needs to know about the host.
type Env struct {
	WAN      string   // WAN interface
	WANAddr4 string   // primary IPv4 on the WAN interface (target of "auto" public IPv4)
	KeepTCP  []string // ports/ranges that stay on the VPS when its IPv4 is forwarded
	KeepUDP  []string
	DashPort int // dashboard TCP port (0 = unknown)
	// DashPublicBind: WGDASH_BIND is not loopback, so the dashboard port is served to everyone.
	DashPublicBind bool
	DashTLS        bool     // built-in HTTPS is on (public access listens on 443)
	SSHPorts       []string // ports sshd listens on; never closed by the host firewall
}

func ActivePeers(st *store.State, netID string) []store.Peer {
	var out []store.Peer
	for _, p := range st.Peers {
		if p.Enabled && (netID == "" || p.NetworkID == netID) {
			out = append(out, p)
		}
	}
	return out
}

// LinkedNetworkIDs is netID and every network it exchanges traffic with, whichever side may start.
func LinkedNetworkIDs(st *store.State, netID string) []string {
	ids := []string{netID}
	for _, l := range slices.Concat(st.Links, st.OneWay) {
		if l[0] == netID {
			ids = append(ids, l[1])
		} else if l[1] == netID {
			ids = append(ids, l[0])
		}
	}
	return ids
}

func ExitPeer(st *store.State, n *store.Network) *store.Peer {
	if n.Egress != store.EgressPeer || n.ExitPeerID == "" {
		return nil
	}
	p := st.Peer(n.ExitPeerID)
	if p == nil || !p.Enabled {
		return nil
	}
	return p
}

func IsExit(st *store.State, p *store.Peer) bool {
	for _, n := range st.Networks {
		if n.Egress == store.EgressPeer && n.ExitPeerID == p.ID {
			return true
		}
	}
	return false
}

// PublicIPv4 resolves the VPS address forwarded to p ("" if none).
func PublicIPv4(p *store.Peer, env Env) string {
	if p.PublicIPv4 == "auto" {
		return env.WANAddr4
	}
	return p.PublicIPv4
}

func is6(cidr string) bool { return strings.Contains(cidr, ":") }

func split46(cidrs []string) (v4, v6 []string) {
	for _, c := range cidrs {
		if is6(c) {
			v6 = append(v6, c)
		} else {
			v4 = append(v4, c)
		}
	}
	return
}

// ----------------------------------------------------------------- server side

func ServerAllowedIPs(st *store.State, p *store.Peer) []string {
	ips := []string{p.Address + "/32"}
	if p.Address6 != "" {
		ips = append(ips, p.Address6+"/128")
	}
	ips = append(ips, p.RoutedSubnets...)
	ips = append(ips, p.PublicPrefixes...)
	if IsExit(st, p) {
		ips = append(ips, "0.0.0.0/0", "::/0")
	}
	return ips
}

// ServerConf renders the interface config in `wg setconf` format (no wg-quick keys).
func ServerConf(st *store.State, n *store.Network) string {
	var b strings.Builder
	fmt.Fprintf(&b, "[Interface]\nPrivateKey = %s\nListenPort = %d\n\n", n.PrivateKey, n.Port)
	for _, p := range ActivePeers(st, n.ID) {
		fmt.Fprintf(&b, "# %s (%s)\n[Peer]\nPublicKey = %s\nPresharedKey = %s\nAllowedIPs = %s\n\n",
			p.Name, p.ID, p.PublicKey, p.PSK, strings.Join(ServerAllowedIPs(st, &p), ", "))
	}
	return b.String()
}

// ----------------------------------------------------------------- client side

func dedupe(in []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// SplitAllowedIPs is everything a peer exchanges traffic with through the VPS, excluding the internet.
func SplitAllowedIPs(st *store.State, p *store.Peer) []string {
	var out []string
	for _, nid := range LinkedNetworkIDs(st, p.NetworkID) {
		n := st.Network(nid)
		out = append(out, n.CIDR)
		if n.CIDR6 != "" {
			out = append(out, n.CIDR6)
		}
		for _, o := range ActivePeers(st, nid) {
			if o.ID != p.ID {
				if nid != p.NetworkID || !n.Isolate {
					out = append(out, o.RoutedSubnets...)
				}
				out = append(out, o.PublicPrefixes...)
			}
		}
	}
	return dedupe(out)
}

// EffectiveRouting is the routing mode actually used: full tunnel degrades to split when the
// peer cannot reach the internet through the VPN anyway, and exit nodes are always split.
func EffectiveRouting(st *store.State, p *store.Peer) string {
	if IsExit(st, p) {
		return store.RoutingSplit
	}
	if p.Routing == store.RoutingFull {
		if n := st.Network(p.NetworkID); p.NoInternet || (n != nil && n.Egress == store.EgressNone) {
			return store.RoutingSplit
		}
	}
	return p.Routing
}

func ClientAllowedIPs(st *store.State, p *store.Peer) []string {
	switch EffectiveRouting(st, p) {
	case store.RoutingFull:
		return []string{"0.0.0.0/0", "::/0"}
	case store.RoutingCustom:
		return append([]string{}, p.ClientAllowedIPs...)
	default:
		return dedupe(append(SplitAllowedIPs(st, p), p.ClientAllowedIPs...))
	}
}

// natSources lists the addresses a Linux gateway hides behind its own when it forwards their traffic.
// With Masquerade on, that is everyone who can come in through the tunnel: its network, the linked
// ones and the LANs behind their peers. Miss one, and the LAN sends its replies to its own router.
// An exit peer with a routed LAN only translates its own network.
func natSources(st *store.State, p *store.Peer) []string {
	if !p.SiteNAT {
		n := st.Network(p.NetworkID)
		if n.CIDR6 == "" {
			return []string{n.CIDR}
		}
		return []string{n.CIDR, n.CIDR6}
	}
	// public prefixes are never translated
	public := map[string]bool{}
	for _, o := range st.Peers {
		for _, prefix := range o.PublicPrefixes {
			public[prefix] = true
		}
	}
	var out []string
	for _, src := range SplitAllowedIPs(st, p) {
		if !public[src] {
			out = append(out, src)
		}
	}
	return out
}

func ClientConf(st *store.State, p *store.Peer, env Env) string {
	return clientConf(st, p, env, confOpts{})
}

type confOpts struct {
	noDNS   bool   // leave out the DNS server
	keyFile string // read the private key from this file instead of having it in the config
}

// confAddress is the config line with the peer's own addresses.
func confAddress(p *store.Peer) string {
	addrs := p.Address + "/32"
	if p.Address6 != "" {
		addrs += ", " + p.Address6 + "/128"
	}
	return "Address = " + addrs
}

func clientConf(st *store.State, p *store.Peer, env Env, o confOpts) string {
	n := st.Network(p.NetworkID)
	s := st.Settings
	endpoint := s.Endpoint
	if endpoint == "" {
		endpoint = "<VPS_PUBLIC_IP>"
	}
	if a, err := netip.ParseAddr(endpoint); err == nil && a.Is6() {
		endpoint = "[" + endpoint + "]"
	}
	dns := firstNonEmpty(p.DNS, n.DNS, s.DefaultDNS)
	priv := p.PrivateKey
	if priv == "" {
		priv = "<YOUR_PRIVATE_KEY>"
	}
	mtu := n.MTU
	if mtu == 0 {
		mtu = 1420
	}

	var b strings.Builder
	fmt.Fprintf(&b, "# wgdash peer: %s  network: %s (%s)\n", p.Name, n.Name, n.Iface)
	if pub := PublicIPv4(p, env); pub != "" {
		fmt.Fprintf(&b, "# Public IPv4 %s: inbound traffic is forwarded to this peer (except ports kept on the VPS),\n", pub)
		b.WriteString("# and its outbound traffic leaves from that address.\n")
	}
	for _, pp := range p.PublicPrefixes {
		fmt.Fprintf(&b, "# Public prefix %s is routed to this peer without NAT – assign it to your LAN.\n", pp)
	}
	b.WriteString("[Interface]\n")
	if o.keyFile != "" {
		fmt.Fprintf(&b, "PostUp = wg set %%i private-key %s\n", o.keyFile)
	} else {
		fmt.Fprintf(&b, "PrivateKey = %s\n", priv)
	}
	b.WriteString(confAddress(p) + "\n")
	if dns != "" && !o.noDNS {
		fmt.Fprintf(&b, "DNS = %s\n", dns)
	}
	fmt.Fprintf(&b, "MTU = %d\n", mtu)

	exit := IsExit(st, p)
	if exit || len(p.RoutedSubnets) > 0 || len(p.PublicPrefixes) > 0 {
		// Linux peers running wg-quick: forward (and optionally NAT) traffic from the tunnel.
		b.WriteString("# This peer forwards traffic for the VPN (exit node / site gateway).\n")
		// PostDown: a firewall reload may have removed a rule already, and the others still have to go
		b.WriteString("PostUp = sysctl -qw net.ipv4.ip_forward=1\n")
		if len(p.PublicPrefixes) > 0 || n.CIDR6 != "" {
			b.WriteString("PostUp = sysctl -qw net.ipv6.conf.all.forwarding=1\n")
		}
		b.WriteString("PostUp = iptables -I FORWARD -i %i -j ACCEPT; iptables -I FORWARD -o %i -j ACCEPT\n")
		b.WriteString("PostDown = iptables -D FORWARD -i %i -j ACCEPT || true; iptables -D FORWARD -o %i -j ACCEPT || true\n")
		if len(p.PublicPrefixes) > 0 {
			b.WriteString("PostUp = ip6tables -I FORWARD -i %i -j ACCEPT; ip6tables -I FORWARD -o %i -j ACCEPT\n")
			b.WriteString("PostDown = ip6tables -D FORWARD -i %i -j ACCEPT || true; ip6tables -D FORWARD -o %i -j ACCEPT || true\n")
		}
		if exit || (len(p.RoutedSubnets) > 0 && p.SiteNAT) {
			v4, v6 := split46(natSources(st, p))
			masquerade := func(cmd string, sources []string) {
				for _, src := range sources {
					fmt.Fprintf(&b, "PostUp = %s -t nat -A POSTROUTING -s %s ! -o %%i -j MASQUERADE\n", cmd, src)
					fmt.Fprintf(&b, "PostDown = %s -t nat -D POSTROUTING -s %s ! -o %%i -j MASQUERADE || true\n", cmd, src)
				}
			}
			masquerade("iptables", v4)
			if n.CIDR6 != "" {
				masquerade("ip6tables", v6)
			}
		}
	}
	fmt.Fprintf(&b, "\n[Peer]\nPublicKey = %s\nPresharedKey = %s\nEndpoint = %s:%d\nAllowedIPs = %s\n",
		n.PublicKey, p.PSK, endpoint, n.Port, strings.Join(ClientAllowedIPs(st, p), ", "))
	if p.Keepalive > 0 {
		fmt.Fprintf(&b, "PersistentKeepalive = %d\n", p.Keepalive)
	}
	return b.String()
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// ----------------------------------------------------------------- reachability

// Internet describes how a peer reaches the internet:
// "vps" (through the VPS), "exit" (through the network's exit peer), "local" (its own
// connection – not through the VPN), "blocked" (sent into the tunnel, but dropped there: switched off
// for this peer, or no working egress) or "exit-node" (it is the exit).
func Internet(st *store.State, p *store.Peer, env Env) string {
	if IsExit(st, p) {
		return "exit-node"
	}
	if !slices.Contains(ClientAllowedIPs(st, p), "0.0.0.0/0") {
		return "local"
	}
	if p.NoInternet {
		return "blocked"
	}
	n := st.Network(p.NetworkID)
	switch n.Egress {
	case store.EgressNAT:
		if env.WAN != "" {
			return "vps"
		}
	case store.EgressPeer:
		if ExitPeer(st, n) != nil {
			return "exit"
		}
	}
	return "blocked"
}

// mayOpen reports whether the firewall lets a open connections to b.
func mayOpen(st *store.State, a, b *store.Peer) bool {
	if a.NetworkID == b.NetworkID {
		return !st.Network(a.NetworkID).Isolate
	}
	return st.Allows(a.NetworkID, b.NetworkID)
}

// Reaches lists, for every peer, the peers whose tunnel address it can open connections to. Both
// ends need a route to the other, which custom routes may leave out.
func Reaches(st *store.State) map[string][]string {
	type end struct {
		peer   *store.Peer
		addr   netip.Addr
		routes []netip.Prefix // what the peer sends into the tunnel, and accepts from it
	}
	out := map[string][]string{}
	var ends []end
	// working out a peer's routes looks at every other peer, so do it once each, not once per pair
	for i := range st.Peers {
		p := &st.Peers[i]
		out[p.ID] = []string{}
		addr, err := netip.ParseAddr(p.Address)
		if !p.Enabled || err != nil {
			continue
		}
		e := end{peer: p, addr: addr}
		for _, c := range ClientAllowedIPs(st, p) {
			if pf, err := netip.ParsePrefix(c); err == nil {
				e.routes = append(e.routes, pf)
			}
		}
		ends = append(ends, e)
	}
	routes := func(from, to end) bool {
		return slices.ContainsFunc(from.routes, func(pf netip.Prefix) bool { return pf.Contains(to.addr) })
	}
	for _, a := range ends {
		for _, b := range ends {
			if a.peer != b.peer && mayOpen(st, a.peer, b.peer) && routes(a, b) && routes(b, a) {
				out[a.peer.ID] = append(out[a.peer.ID], b.peer.ID)
			}
		}
	}
	return out
}

// ----------------------------------------------------------------- nftables

func set(items []string) string { return "{ " + strings.Join(items, ", ") + " }" }

// KeepPorts returns the ports that stay on the VPS when its IPv4 is forwarded to a peer:
// the WireGuard listen ports, plus env (listening sockets) and settings.
func KeepPorts(st *store.State, env Env) (tcp, udp []string) {
	tcp = append(tcp, env.KeepTCP...)
	udp = append(udp, env.KeepUDP...)
	// The dashboard's public ports, from the settings and not from what listens right now: its
	// listeners start after the rules are written, and until the next apply the port would go to
	// the peer, whose machine would then answer under the dashboard's name.
	if env.DashPublicBind && env.DashPort > 0 {
		tcp = append(tcp, strconv.Itoa(env.DashPort))
	}
	if st.Settings.DashboardAccess == store.AccessPublic && env.DashTLS {
		tcp = append(tcp, "443")
	}
	for _, n := range st.Networks {
		udp = append(udp, strconv.Itoa(n.Port))
	}
	for _, kp := range st.Settings.KeepPorts {
		proto, port, _ := strings.Cut(kp, "/")
		if proto == "tcp" {
			tcp = append(tcp, port)
		} else {
			udp = append(udp, port)
		}
	}
	sortPorts := func(l []string) []string {
		l = dedupe(l)
		slices.SortFunc(l, func(a, b string) int {
			ai, _ := strconv.Atoi(strings.SplitN(a, "-", 2)[0])
			bi, _ := strconv.Atoi(strings.SplitN(b, "-", 2)[0])
			return ai - bi
		})
		return l
	}
	return sortPorts(tcp), sortPorts(udp)
}

func NftRuleset(st *store.State, env Env) string {
	wan := env.WAN
	var ifs []string
	for _, n := range st.Networks {
		ifs = append(ifs, strconv.Quote(n.Iface))
	}
	allIfaces := set(ifs)
	ifaceOf := func(p *store.Peer) string { return strconv.Quote(st.Network(p.NetworkID).Iface) }

	// everything reachable through the VPN (destinations a "no internet" peer may use)
	var internal []string
	for _, n := range st.Networks {
		internal = append(internal, n.CIDR)
		if n.CIDR6 != "" {
			internal = append(internal, n.CIDR6)
		}
	}
	for _, p := range ActivePeers(st, "") {
		internal = append(internal, p.RoutedSubnets...)
		internal = append(internal, p.PublicPrefixes...)
	}
	internal4, internal6 := split46(dedupe(internal))

	type pubPeer struct {
		p   store.Peer
		pub string
	}
	var pubs []pubPeer
	for _, p := range ActivePeers(st, "") {
		if pub := PublicIPv4(&p, env); pub != "" {
			pubs = append(pubs, pubPeer{p, pub})
		}
	}

	fwd := []string{"ct state established,related accept", "ct state invalid drop"}
	var pre, nat []string

	if wan != "" {
		w := strconv.Quote(wan)
		// inbound from the internet: only to forwarded public IPv4s and routed public prefixes
		for _, p := range ActivePeers(st, "") {
			v4, v6 := split46(p.PublicPrefixes)
			if len(v4) > 0 {
				fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s ip daddr %s accept", w, ifaceOf(&p), set(v4)))
			}
			if len(v6) > 0 {
				fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s ip6 daddr %s accept", w, ifaceOf(&p), set(v6)))
			}
		}
		if len(pubs) > 0 {
			fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s ct status dnat accept", w, allIfaces))
		}
		fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s drop", w, allIfaces))

		keepTCP, keepUDP := KeepPorts(st, env)
		for _, pp := range pubs {
			if len(keepTCP) > 0 {
				pre = append(pre, fmt.Sprintf("ip daddr %s tcp dport %s return", pp.pub, set(keepTCP)))
			}
			if len(keepUDP) > 0 {
				pre = append(pre, fmt.Sprintf("ip daddr %s udp dport %s return", pp.pub, set(keepUDP)))
			}
			// from the internet, and hairpin from other VPN peers
			pre = append(pre, fmt.Sprintf("iifname %s ip daddr %s dnat ip to %s",
				set(append([]string{w}, ifs...)), pp.pub, pp.p.Address))
			src4, _ := split46(append([]string{pp.p.Address + "/32"}, pp.p.RoutedSubnets...))
			nat = append(nat, fmt.Sprintf("oifname %s ip saddr %s snat ip to %s", w, set(src4), pp.pub))
		}
	}

	// peers without internet: only VPN destinations
	for _, p := range ActivePeers(st, "") {
		if !p.NoInternet {
			continue
		}
		srcs := append([]string{p.Address + "/32"}, p.RoutedSubnets...)
		if p.Address6 != "" {
			srcs = append(srcs, p.Address6+"/128")
		}
		s4, s6 := split46(srcs)
		fwd = append(fwd, fmt.Sprintf("iifname %s ip saddr %s ip daddr != %s drop", ifaceOf(&p), set(s4), set(internal4)))
		if len(s6) > 0 {
			if len(internal6) > 0 {
				fwd = append(fwd, fmt.Sprintf("iifname %s ip6 saddr %s ip6 daddr != %s drop", ifaceOf(&p), set(s6), set(internal6)))
			} else {
				fwd = append(fwd, fmt.Sprintf("iifname %s ip6 saddr %s drop", ifaceOf(&p), set(s6)))
			}
		}
	}

	for _, n := range st.Networks {
		i := strconv.Quote(n.Iface)
		// the network's own addresses, and the LANs behind its peers
		own4, own6 := []string{n.CIDR}, []string{}
		if n.CIDR6 != "" {
			own6 = append(own6, n.CIDR6)
		}
		for _, p := range ActivePeers(st, n.ID) {
			r4, r6 := split46(p.RoutedSubnets)
			own4, own6 = append(own4, r4...), append(own6, r6...)
		}
		if n.Isolate {
			// by destination only: a peer may also send from its public prefix, which is not in the list
			fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s ip daddr %s drop", i, i, set(own4)))
			if len(own6) > 0 {
				fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s ip6 daddr %s drop", i, i, set(own6)))
			}
		}
		fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s accept", i, i))
		for _, o := range st.Networks {
			if o.ID == n.ID {
				continue
			}
			verdict := "drop"
			if st.Allows(n.ID, o.ID) {
				verdict = "accept"
			}
			fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s %s", i, strconv.Quote(o.Iface), verdict))
		}
		if n.Egress == store.EgressNAT && wan != "" {
			w := strconv.Quote(wan)
			fwd = append(fwd, fmt.Sprintf("iifname %s oifname %s accept", i, w))
			nat = append(nat, fmt.Sprintf("oifname %s ip saddr %s masquerade", w, set(own4)))
			if len(own6) > 0 {
				nat = append(nat, fmt.Sprintf("oifname %s ip6 saddr %s masquerade", w, set(own6)))
			}
		} else {
			// egress=peer leaves via the same wg iface (allowed above); anything else is blocked
			fwd = append(fwd, fmt.Sprintf("iifname %s oifname != %s drop", i, allIfaces))
		}
	}

	if len(nat) == 0 {
		nat = []string{"# no NAT networks"}
	}
	input := inputChain(st, env, ifs)
	ind := func(l []string) string { return "    " + strings.Join(l, "\n    ") }
	prerouting := ""
	if len(pre) > 0 {
		prerouting = fmt.Sprintf(`  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
%s
  }
`, ind(pre))
	}
	return fmt.Sprintf(`# generated by wgdash - do not edit
add table inet wgdash
delete table inet wgdash
table inet wgdash {
  chain forward {
    type filter hook forward priority filter - 5; policy accept;
%s
  }
%s%s  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
%s
  }
  chain mss {
    type filter hook forward priority mangle; policy accept;
    oifname %s tcp flags syn tcp option maxseg size set rt mtu
    iifname %s tcp flags syn tcp option maxseg size set rt mtu
  }
}
`, ind(fwd), prerouting, input, ind(nat), allIfaces, allIfaces)
}

// HostOpenPorts returns what the host firewall lets in from the internet, and why.
func HostOpenPorts(st *store.State, env Env) (ssh, tcp, udp []string) {
	ssh = dedupe(env.SSHPorts)
	if len(ssh) == 0 {
		ssh = []string{"22"} // never guess that SSH is unused
	}
	if env.DashPublicBind && env.DashPort > 0 {
		tcp = append(tcp, strconv.Itoa(env.DashPort))
	}
	if st.Settings.DashboardAccess == store.AccessPublic && env.DashTLS {
		tcp = append(tcp, "443")
	}
	for _, n := range st.Networks {
		udp = append(udp, strconv.Itoa(n.Port))
	}
	for _, op := range st.Settings.Host.OpenPorts {
		proto, port, _ := strings.Cut(op, "/")
		if proto == "tcp" {
			tcp = append(tcp, port)
		} else {
			udp = append(udp, port)
		}
	}
	return ssh, dedupe(tcp), dedupe(udp)
}

// inputChain renders the rules for traffic addressed to the VPS itself.
//
// Without the host firewall it only shields a VPN-only dashboard. With it, the chain drops
// every new connection that is not explicitly let in. A drop here is final whatever other
// firewall tables say, so SSH is always let in.
func inputChain(st *store.State, env Env, ifs []string) string {
	h := st.Settings.Host
	var in []string
	// VPN-only dashboard: it listens on the VPN server addresses, which other hosts on the WAN
	// segment could still address directly. Only accept it from the tunnels and loopback.
	if st.Settings.DashboardAccess == store.AccessVPN && env.DashPort > 0 && len(ifs) > 0 {
		var a4, a6 []string
		for _, n := range st.Networks {
			a4 = append(a4, store.ServerAddr(n.CIDR).String())
			if n.CIDR6 != "" {
				a6 = append(a6, store.ServerAddr(n.CIDR6).String())
			}
		}
		from := set(append([]string{strconv.Quote("lo")}, ifs...))
		in = append(in, fmt.Sprintf("tcp dport %d ip daddr %s iifname != %s drop", env.DashPort, set(a4), from))
		if len(a6) > 0 {
			in = append(in, fmt.Sprintf("tcp dport %d ip6 daddr %s iifname != %s drop", env.DashPort, set(a6), from))
		}
	}
	if !h.Firewall {
		if len(in) == 0 {
			return ""
		}
		return fmt.Sprintf(`  chain input {
    type filter hook input priority filter - 5; policy accept;
%s
  }
`, "    "+strings.Join(in, "\n    "))
	}

	ssh, tcp, udp := HostOpenPorts(st, env)
	rules := []string{
		"ct state established,related accept",
		"ct state invalid drop",
		`iifname "lo" accept`,
	}
	rules = append(rules, in...)
	rules = append(rules,
		"icmp type echo-request limit rate 20/second burst 40 packets accept",
		"icmp type { destination-unreachable, time-exceeded, parameter-problem } accept",
		// neighbour discovery, router advertisements and path MTU discovery must keep working
		"icmpv6 type echo-request limit rate 20/second burst 40 packets accept",
		"icmpv6 type != echo-request accept",
		"udp sport 67 udp dport 68 accept",
		"ip6 saddr fe80::/10 udp dport 546 accept",
	)
	sets := ""
	if h.SSHGuard {
		sets = `  set ssh_guard4 {
    type ipv4_addr; size 65536; flags dynamic, timeout; timeout 10m;
  }
  set ssh_guard6 {
    type ipv6_addr; size 65536; flags dynamic, timeout; timeout 10m;
  }
`
		wanOnly := ""
		if len(ifs) > 0 {
			wanOnly = "iifname != " + set(ifs) + " "
		}
		rules = append(rules,
			fmt.Sprintf("%stcp dport %s ct state new add @ssh_guard4 { ip saddr limit rate over %s } drop", wanOnly, set(ssh), SSHGuardRate),
			fmt.Sprintf("%stcp dport %s ct state new add @ssh_guard6 { ip6 saddr limit rate over %s } drop", wanOnly, set(ssh), SSHGuardRate))
	}
	rules = append(rules, fmt.Sprintf("tcp dport %s accept", set(ssh)))
	if len(tcp) > 0 {
		rules = append(rules, fmt.Sprintf("tcp dport %s accept", set(tcp)))
	}
	if len(udp) > 0 {
		rules = append(rules, fmt.Sprintf("udp dport %s accept", set(udp)))
	}
	if len(ifs) > 0 {
		vpn := set(ifs)
		if h.TrustVPN {
			rules = append(rules, fmt.Sprintf("iifname %s accept", vpn))
		} else if st.Settings.DashboardAccess == store.AccessVPN && env.DashPort > 0 {
			rules = append(rules, fmt.Sprintf("iifname %s tcp dport %d accept", vpn, env.DashPort))
		}
	}
	return sets + fmt.Sprintf(`  chain input {
    type filter hook input priority filter - 5; policy drop;
%s
  }
`, "    "+strings.Join(rules, "\n    "))
}

// SSHGuardRate is how many new SSH connections one address may open before it is dropped.
const SSHGuardRate = "10/minute burst 10 packets"

// ----------------------------------------------------------------- ip plan

func prefixLen(cidr string) int { return netip.MustParsePrefix(cidr).Bits() }

func IfaceCommands(n *store.Network, confPath string) [][]string {
	i := n.Iface
	mtu := n.MTU
	if mtu == 0 {
		mtu = 1420
	}
	cmds := [][]string{
		{"ip", "link", "set", "dev", i, "alias", IfaceAlias},
		{"wg", "syncconf", i, confPath},
		{"ip", "address", "flush", "dev", i},
		{"ip", "address", "add", fmt.Sprintf("%s/%d", store.ServerAddr(n.CIDR), prefixLen(n.CIDR)), "dev", i},
	}
	if n.CIDR6 != "" {
		cmds = append(cmds, []string{"ip", "-6", "address", "add",
			fmt.Sprintf("%s/%d", store.ServerAddr(n.CIDR6), prefixLen(n.CIDR6)), "dev", i})
	}
	return append(cmds, []string{"ip", "link", "set", "dev", i, "mtu", strconv.Itoa(mtu), "up"})
}

// RouteCommands returns routes for site subnets and public prefixes, and policy routing for
// exit-peer egress. Run after flushing routes with proto RouteProto and our rule priorities.
func RouteCommands(st *store.State) [][]string {
	var cmds [][]string
	for idx := range st.Networks {
		n := &st.Networks[idx]
		for _, p := range ActivePeers(st, n.ID) {
			for _, s := range append(append([]string{}, p.RoutedSubnets...), p.PublicPrefixes...) {
				fam := "-4"
				if is6(s) {
					fam = "-6"
				}
				cmds = append(cmds, []string{"ip", fam, "route", "replace", s, "dev", n.Iface, "proto", RouteProto})
			}
		}
		ep := ExitPeer(st, n)
		if ep == nil {
			continue
		}
		table := strconv.Itoa(TableBase + idx)
		prio := RulePrioBase + idx*10
		type fam struct{ flag, cidr, epIP, def string }
		fams := []fam{{"-4", n.CIDR, ep.Address + "/32", "0.0.0.0/0"}}
		if n.CIDR6 != "" && ep.Address6 != "" {
			fams = append(fams, fam{"-6", n.CIDR6, ep.Address6 + "/128", "::/0"})
		}
		for _, f := range fams {
			cmds = append(cmds,
				[]string{"ip", f.flag, "route", "replace", f.def, "dev", n.Iface, "table", table, "proto", RouteProto},
				// the exit peer's own traffic must not loop back into itself
				[]string{"ip", f.flag, "rule", "add", "from", f.epIP, "lookup", "main", "priority", strconv.Itoa(prio)},
				// specific routes (other VPN nets, site subnets, local LANs) still win
				[]string{"ip", f.flag, "rule", "add", "from", f.cidr, "lookup", "main", "suppress_prefixlength", "0",
					"priority", strconv.Itoa(prio + 1)},
				// everything else from this network goes to the exit peer
				[]string{"ip", f.flag, "rule", "add", "from", f.cidr, "lookup", table, "priority", strconv.Itoa(prio + 2)},
			)
		}
	}
	return cmds
}
