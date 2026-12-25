package render

import (
	"fmt"
	"net/netip"
	"regexp"
	"strings"

	"github.com/9zigen/wgdash/internal/store"
)

// MikroTik export: a RouterOS 7 script that adds a *new* WireGuard interface for this peer
// without touching anything that already exists on the router (other tunnels, the main
// routing table, port forwards, interface lists). Every object it creates carries the
// comment "wgdash <iface>", and the script starts by removing its own objects, so it can be
// re-run safely. RemoveScript undoes it.
//
// Routing uses a dedicated table plus routing rules instead of changing the main table:
//   - private destinations (RFC 1918, CGNAT, ULA) always use the main table, so existing
//     private connections keep working;
//   - the tunnel address and the public prefixes always use the VPS table;
//   - mode "full": the LAN subnets use the VPS table too (all LAN internet via the VPS);
//   - mode "inbound": only replies to connections that arrived through the VPS go back
//     through it (connection mark -> routing mark); the LAN's IPv4 internet stays on the ISP.

// Mode "wan" is different in kind: the tunnel becomes a regular WAN uplink. The interface joins
// the router's WAN interface list, so the firewall and NAT rules the admin already has apply to
// it, and two /1 routes send all internet traffic through it. No routing table, marks or filter
// rules of our own are added.

const (
	MikroTikFull    = "full"
	MikroTikInbound = "inbound"
	MikroTikWAN     = "wan"
	// MikroTikSite joins the router's LAN to the other sites and nothing else: the tunnel only
	// carries the VPN networks, the router's internet connection and firewall stay as they are.
	MikroTikSite = "site"
)

type MikroTikOpts struct {
	Mode        string   `json:"mode"`         // inbound | full | wan | site
	Iface       string   `json:"iface"`        // new WireGuard interface name
	ListenPort  int      `json:"listen_port"`  // local port (must not clash with other WireGuard interfaces)
	LANIface    string   `json:"lan_iface"`    // LAN bridge/interface (IPv6 prefix is advertised there)
	LANSubnets  []string `json:"lan_subnets"`  // IPv4 LAN subnets (mode full)
	IPv6Inbound bool     `json:"ipv6_inbound"` // allow new inbound IPv6 connections to the LAN
	DMZHost     string   `json:"dmz_host"`     // forward all inbound IPv4 to this LAN host
	WANList     string   `json:"wan_list"`     // mode wan: interface list the firewall treats as WAN
	// ISPIface (mode wan) lists the internet uplinks the tunnel itself runs over, in order of
	// preference, separated by commas: an interface name for point-to-point links (PPPoE), the
	// gateway address for Ethernet/DHCP uplinks. The tunnel moves to the next when one fails.
	ISPIface string `json:"isp_iface"`
	// KeepISPInbound (mode wan) keeps connections that arrive on an ISP uplink's own public
	// address working: their replies leave through the uplink they came in on.
	KeepISPInbound bool `json:"keep_isp_inbound"`

	uplinks []string
}

var rosNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$`)

var privateDsts = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"}

func (o *MikroTikOpts) normalize(p *store.Peer) error {
	if o.Mode == "" {
		o.Mode = MikroTikInbound
	}
	if o.Mode != MikroTikFull && o.Mode != MikroTikInbound && o.Mode != MikroTikWAN && o.Mode != MikroTikSite {
		return &store.ValidationError{Msg: "mode must be inbound, full, wan or site"}
	}
	if o.WANList == "" {
		o.WANList = "WAN"
	}
	if strings.TrimSpace(o.ISPIface) == "" {
		o.ISPIface = "pppoe-out1"
	}
	o.uplinks = strings.FieldsFunc(o.ISPIface, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' })
	if len(o.uplinks) == 0 || len(o.uplinks) > 4 {
		return &store.ValidationError{Msg: "give one to four internet uplinks"}
	}
	for _, u := range o.uplinks {
		if _, err := netip.ParseAddr(u); err != nil && !rosNameRE.MatchString(u) {
			return &store.ValidationError{Msg: "internet uplinks: interface names or gateway addresses, separated by commas"}
		}
	}
	if !rosNameRE.MatchString(o.WANList) {
		return &store.ValidationError{Msg: "interface and list names: letters, digits, _ . - only"}
	}
	if o.Iface == "" {
		o.Iface = "wg-vps"
	}
	if o.LANIface == "" {
		o.LANIface = "bridge"
	}
	if o.ListenPort == 0 {
		o.ListenPort = 13232
	}
	if !rosNameRE.MatchString(o.Iface) || !rosNameRE.MatchString(o.LANIface) {
		return &store.ValidationError{Msg: "interface names: letters, digits, _ . - only"}
	}
	if o.ListenPort < 1 || o.ListenPort > 65535 {
		return &store.ValidationError{Msg: "listen port out of range"}
	}
	if len(o.LANSubnets) == 0 {
		o.LANSubnets, _ = split46(p.RoutedSubnets)
	}
	subs, err := store.NormCIDRList(o.LANSubnets, "LAN subnet")
	if err != nil {
		return err
	}
	o.LANSubnets = nil
	for _, s := range subs {
		if is6(s) {
			return &store.ValidationError{Msg: "LAN subnets: IPv4 only (IPv6 uses the public prefix)"}
		}
		o.LANSubnets = append(o.LANSubnets, s)
	}
	if o.Mode == MikroTikFull && len(o.LANSubnets) == 0 {
		return &store.ValidationError{Msg: "full mode needs the LAN's IPv4 subnet(s)"}
	}
	if o.DMZHost != "" {
		a, err := netip.ParseAddr(o.DMZHost)
		if err != nil || !a.Is4() {
			return &store.ValidationError{Msg: "DMZ host must be an IPv4 address"}
		}
	}
	return nil
}

func q(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, `$`, `\$`).Replace(s) + `"`
}

// removeLines deletes every object tagged with tag, in dependency order.
func removeLines(tag string) []string {
	menus := []string{
		"/interface list member", "/ip firewall filter", "/ip firewall nat", "/ip firewall mangle", "/ipv6 firewall filter",
		"/ip firewall address-list", "/ipv6 firewall address-list", "/routing rule",
		"/ip route", "/ipv6 route", "/ip address", "/ipv6 address", "/routing table",
		"/interface wireguard peers", "/interface wireguard",
	}
	out := make([]string, 0, len(menus))
	for _, m := range menus {
		out = append(out, fmt.Sprintf("%s remove [find where comment~%s]", m, q("^"+tag+"(:|$)")))
	}
	return out
}

// MikroTikRemoveScript undoes MikroTikScript.
func MikroTikRemoveScript(p *store.Peer, o MikroTikOpts) (string, error) {
	if err := o.normalize(p); err != nil {
		return "", err
	}
	tag := "wgdash " + o.Iface
	return fmt.Sprintf("# wgdash - remove the %s setup for peer %q\n%s\n:log info \"wgdash: removed %s\"\n",
		o.Iface, p.Name, strings.Join(removeLines(tag), "\n"), o.Iface), nil
}

func first64(prefix string) (string, bool) {
	pf, err := netip.ParsePrefix(prefix)
	if err != nil || !pf.Addr().Is6() || pf.Bits() > 64 {
		return "", false
	}
	return store.AddrAdd(pf.Addr(), 1).String() + "/64", true
}

func MikroTikScript(st *store.State, p *store.Peer, env Env, o MikroTikOpts) (string, error) {
	if err := o.normalize(p); err != nil {
		return "", err
	}
	n := st.Network(p.NetworkID)
	tag := "wgdash " + o.Iface
	c := func(extra string) string {
		if extra == "" {
			return "comment=" + q(tag)
		}
		return "comment=" + q(tag+": "+extra)
	}
	wg := o.Iface
	var b strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }
	// firewall rule placed at the top of a chain (works on an empty rule list too)
	top := func(menu, args string) {
		// place-before takes an item id; a bare number only works after an interactive "print"
		w(":if ([:len [%s find where !dynamic]] > 0) do={%s add %s place-before=[:pick [%s find where !dynamic] 0]} else={%s add %s}",
			menu, menu, args, menu, menu, args)
	}

	endpoint := st.Settings.Endpoint
	if endpoint == "" {
		endpoint = env.WANAddr4
	}
	if endpoint == "" {
		endpoint = "<VPS_PUBLIC_IP>"
	}
	priv := p.PrivateKey
	if priv == "" {
		priv = "<YOUR_PRIVATE_KEY>"
	}
	mtu := n.MTU
	if mtu == 0 {
		mtu = 1420
	}
	pub4 := PublicIPv4(p, env)
	_, pub6 := split46(p.PublicPrefixes)
	pubOther4, _ := split46(p.PublicPrefixes)
	vpn := SplitAllowedIPs(st, p)
	vpn4, vpn6 := split46(vpn)
	// own public prefixes are not "VPN" destinations
	vpn4 = slicesWithout(vpn4, p.PublicPrefixes)
	vpn6 = slicesWithout(vpn6, p.PublicPrefixes)

	site := o.Mode == MikroTikSite
	if site && EffectiveRouting(st, p) != store.RoutingFull {
		// honour the peer's own routing: split adds its extra AllowedIPs, custom is used as is
		vpn4, vpn6 = split46(ClientAllowedIPs(st, p))
		vpn4, vpn6 = slicesWithout(vpn4, p.PublicPrefixes), slicesWithout(vpn6, p.PublicPrefixes)
	}
	// The tunnel accepts and carries everything in the other modes; a site only the VPN networks.
	allowed := "0.0.0.0/0,::/0"
	if site {
		allowed = strings.Join(append(append([]string{}, vpn4...), vpn6...), ",")
	}

	modeText := "test - public IP inbound only; the LAN's IPv4 internet keeps using the ISP"
	switch o.Mode {
	case MikroTikSite:
		modeText = "site - joins this LAN to the other sites; the router's internet connection is not touched"
	case MikroTikFull:
		modeText = "full - internet from the listed LAN subnets leaves through the VPS"
	case MikroTikWAN:
		modeText = "regular WAN - the tunnel replaces the ISP uplink as the internet connection; your own firewall applies"
	}
	// In WAN mode the endpoint must be an address: with all traffic (DNS included) going through
	// the tunnel, a hostname could not be resolved before the tunnel is up.
	vpsAddr := env.WANAddr4
	if a, err := netip.ParseAddr(st.Settings.Endpoint); err == nil {
		vpsAddr = a.String()
	}
	if o.Mode == MikroTikWAN && vpsAddr != "" {
		endpoint = vpsAddr
	}
	w("# wgdash - MikroTik RouterOS 7 script for peer %q (network %s / %s)", p.Name, n.Name, n.Iface)
	w("# Mode: %s", modeText)
	if pub4 != "" {
		w("# Public IPv4 %s is forwarded to this router (tunnel address %s).", pub4, p.Address)
	}
	for _, pp := range p.PublicPrefixes {
		w("# Public prefix %s is routed to this router without NAT.", pp)
	}
	if site && (pub4 != "" || len(p.PublicPrefixes) > 0) {
		w("# Note: site mode does not set up those public addresses. Use test, full or regular WAN mode for them.")
	}
	w("# Adds a new interface %q; existing interfaces, routes and rules are left untouched.", wg)
	w("# Everything is tagged comment=%q. Safe to re-run. Requires RouterOS 7.1+.", tag)
	w("")
	w("# --- remove a previous run")
	for _, l := range removeLines(tag) {
		w("%s", l)
	}
	w("")
	w("# --- WireGuard interface and the VPS peer")
	w("/interface wireguard add name=%s listen-port=%d mtu=%d private-key=%s %s", wg, o.ListenPort, mtu, q(priv), c(""))
	ka := ""
	if p.Keepalive > 0 {
		ka = fmt.Sprintf(" persistent-keepalive=%ds", p.Keepalive)
	}
	w("/interface wireguard peers add interface=%s public-key=%s preshared-key=%s endpoint-address=%s endpoint-port=%d allowed-address=%s%s %s",
		wg, q(n.PublicKey), q(p.PSK), q(endpoint), n.Port, allowed, ka, c("VPS"))
	w("")
	w("# --- addresses")
	w("/ip address add address=%s/%d interface=%s %s", p.Address, prefixLen(n.CIDR), wg, c(""))
	if p.Address6 != "" && n.CIDR6 != "" {
		w("/ipv6 address add address=%s/%d interface=%s advertise=no %s", p.Address6, prefixLen(n.CIDR6), wg, c(""))
	}
	for _, pp := range pub6 {
		if site {
			break
		}
		if a, ok := first64(pp); ok {
			w("/ipv6 address add address=%s interface=%s advertise=yes %s", a, o.LANIface, c("public prefix "+pp+" on LAN"))
		}
	}
	w("")
	w("# --- VPN destinations reachable through this tunnel")
	for _, v := range vpn4 {
		w("/ip firewall address-list add list=%s address=%s %s", q("wgdash-"+wg), v, c(""))
	}
	for _, v := range vpn6 {
		w("/ipv6 firewall address-list add list=%s address=%s %s", q("wgdash-"+wg), v, c(""))
	}
	for _, v := range vpn4 {
		if v != n.CIDR {
			w("/ip route add dst-address=%s gateway=%s %s", v, wg, c(""))
		}
	}
	for _, v := range vpn6 {
		if v != n.CIDR6 {
			w("/ipv6 route add dst-address=%s gateway=%s %s", v, wg, c(""))
		}
	}
	w("")
	if site {
		siteMode(w, top, c, o, p, len(vpn6) > 0)
		return b.String(), nil
	}
	if o.Mode == MikroTikWAN {
		wanMode(w, top, c, o, p, vpsAddr, len(pub6) > 0 || n.CIDR6 != "", pub4)
		return b.String(), nil
	}
	w("# --- routing table for traffic that must leave through the VPS")
	w("/routing table add name=%s fib %s", wg, c(""))
	w("/ip route add dst-address=0.0.0.0/0 gateway=%s routing-table=%s %s", wg, wg, c(""))
	if len(pub6) > 0 || n.CIDR6 != "" {
		w("/ipv6 route add dst-address=::/0 gateway=%s routing-table=%s %s", wg, wg, c(""))
	}
	w("# private destinations keep using the main table (existing private connections)")
	for _, d := range privateDsts {
		w("/routing rule add dst-address=%s action=lookup table=main %s", d, c("private"))
	}
	w("# the tunnel address and the public prefixes always use the VPS")
	w("/routing rule add src-address=%s/32 action=lookup table=%s %s", p.Address, wg, c(""))
	for _, pp := range append(append([]string{}, pub6...), pubOther4...) {
		w("/routing rule add src-address=%s action=lookup table=%s %s", pp, wg, c("public prefix"))
	}
	if o.Mode == MikroTikFull {
		w("# full mode: internet from these LAN subnets leaves through the VPS; other subnets keep the ISP")
		for _, s := range o.LANSubnets {
			w("/routing rule add src-address=%s action=lookup table=%s %s", s, wg, c("LAN"))
		}
	}
	w("")
	w("# --- replies to connections that came in through the VPS go back through it")
	w("/ip firewall mangle add chain=prerouting in-interface=%s connection-state=new action=mark-connection new-connection-mark=%s passthrough=yes %s",
		wg, q(wg+"-in"), c(""))
	w("/ip firewall mangle add chain=prerouting in-interface=!%s connection-mark=%s action=mark-routing new-routing-mark=%s passthrough=no %s",
		wg, q(wg+"-in"), wg, c(""))
	// one line: pasted scripts lose :local variables between lines
	w(":if ([:len [/ip firewall filter find where action=fasttrack-connection]] > 0) do={/ip firewall filter add chain=forward connection-mark=%s action=accept place-before=[:pick [/ip firewall filter find where action=fasttrack-connection] 0] %s}",
		q(wg+"-in"), c("keep VPS connections off fasttrack"))
	w("")
	w("# --- NAT: LAN internet traffic leaves as the tunnel address (the VPS maps it to the public IP)")
	w("/ip firewall nat add chain=srcnat out-interface=%s dst-address-list=!%s action=masquerade %s", wg, q("wgdash-"+wg), c(""))
	if o.DMZHost != "" {
		w("/ip firewall nat add chain=dstnat in-interface=%s dst-address=%s src-address-list=!%s action=dst-nat to-addresses=%s %s",
			wg, p.Address, q("wgdash-"+wg), o.DMZHost, c("DMZ - all inbound IPv4 to "+o.DMZHost))
	}
	w("")
	w("# --- firewall: nothing new from the internet except port forwards, the DMZ host and VPN peers")
	w("# (rules are inserted at the top; later lines end up above earlier ones)")
	top("/ip firewall filter", fmt.Sprintf("chain=input in-interface=%s connection-state=new src-address-list=!%s action=drop %s", wg, q("wgdash-"+wg), c("protect the router")))
	top("/ip firewall filter", fmt.Sprintf("chain=forward in-interface=%s connection-state=new action=drop %s", wg, c("")))
	top("/ip firewall filter", fmt.Sprintf("chain=forward in-interface=%s connection-state=new src-address-list=%s action=accept %s", wg, q("wgdash-"+wg), c("VPN peers")))
	top("/ip firewall filter", fmt.Sprintf("chain=forward in-interface=%s connection-nat-state=dstnat action=accept %s", wg, c("port forwards")))
	top("/ipv6 firewall filter", fmt.Sprintf("chain=input in-interface=%s connection-state=new src-address-list=!%s action=drop %s", wg, q("wgdash-"+wg), c("protect the router")))
	top("/ipv6 firewall filter", fmt.Sprintf("chain=forward in-interface=%s connection-state=new action=drop %s", wg, c("")))
	top("/ipv6 firewall filter", fmt.Sprintf("chain=forward in-interface=%s connection-state=new src-address-list=%s action=accept %s", wg, q("wgdash-"+wg), c("VPN peers")))
	if o.IPv6Inbound {
		top("/ipv6 firewall filter", fmt.Sprintf("chain=forward in-interface=%s out-interface=%s connection-state=new action=accept %s", wg, o.LANIface, c("transparent IPv6 inbound")))
	}
	w("")
	w(":log info \"wgdash: %s configured (%s mode)\"", wg, o.Mode)
	return b.String(), nil
}

// siteMode writes the "site" part of the script: NAT behaviour between the sites and the few
// firewall rules that let them talk. Nothing about the router's internet connection changes.
func siteMode(w func(string, ...any), top func(menu, args string), c func(string) string, o MikroTikOpts, p *store.Peer, v6 bool) {
	wg := o.Iface
	list := q("wgdash-" + wg)
	if len(p.RoutedSubnets) == 0 {
		w("# --- NAT: this router's LAN is not announced to the other sites (the peer has no LAN subnet in")
		w("# wgdash), so its devices reach them as the router's tunnel address %s.", p.Address)
		top("/ip firewall nat", fmt.Sprintf("chain=srcnat out-interface=%s action=masquerade %s", wg, c("LAN reaches the sites as the router")))
	} else {
		w("# --- NAT: traffic between the sites is routed, not translated, so both sides see real addresses.")
		w("# This rule comes first so a general masquerade rule cannot catch it.")
		top("/ip firewall nat", fmt.Sprintf("chain=srcnat out-interface=%s dst-address-list=%s action=accept %s", wg, list, c("no NAT towards the sites")))
		if p.SiteNAT {
			w("# \"Masquerade (NAT)\" is set on the peer: devices from the other sites appear in this LAN as the")
			w("# router, so LAN hosts need no route back (use it when this router is not the LAN's gateway).")
			w("/ip firewall nat add chain=srcnat src-address-list=%s out-interface=!%s action=masquerade %s", list, wg, c("sites enter the LAN as the router"))
		}
	}
	w("")
	w("# --- firewall: let the sites talk to each other. The tunnel only accepts the VPN networks, so no")
	w("# drop rules are needed; your internet firewall is not involved.")
	top("/ip firewall filter", fmt.Sprintf("chain=input in-interface=%s src-address-list=%s protocol=icmp action=accept %s", wg, list, c("ping from the sites")))
	top("/ip firewall filter", fmt.Sprintf("chain=forward out-interface=%s dst-address-list=%s action=accept %s", wg, list, c("to the sites")))
	top("/ip firewall filter", fmt.Sprintf("chain=forward in-interface=%s src-address-list=%s action=accept %s", wg, list, c("from the sites")))
	if v6 {
		top("/ipv6 firewall filter", fmt.Sprintf("chain=input in-interface=%s src-address-list=%s protocol=icmpv6 action=accept %s", wg, list, c("ping from the sites")))
		top("/ipv6 firewall filter", fmt.Sprintf("chain=forward out-interface=%s dst-address-list=%s action=accept %s", wg, list, c("to the sites")))
		top("/ipv6 firewall filter", fmt.Sprintf("chain=forward in-interface=%s src-address-list=%s action=accept %s", wg, list, c("from the sites")))
	}
	w("# To manage this router from the other sites as well (Winbox, SSH), add an input rule for that")
	w("# service with in-interface=%s src-address-list=%s.", wg, list)
	w("")
	w(":log info \"wgdash: %s configured (site)\"", wg)
}

// wanMode writes the "regular WAN" part of the script: after it, the router treats the tunnel
// exactly like its internet uplink.
func wanMode(w func(string, ...any), top func(menu, args string), c func(string) string, o MikroTikOpts, p *store.Peer,
	vpsAddr string, v6 bool, pub4 string) {
	wg := o.Iface
	if len(o.uplinks) > 1 {
		w("# --- the tunnel itself runs over your internet uplinks, in this order of preference. When one")
		w("# fails the next route takes over and the tunnel follows; an uplink given as a gateway address")
		w("# is watched with check-gateway=ping, an interface (PPPoE) drops out when it goes down.")
	} else {
		w("# --- the tunnel itself keeps using the ISP uplink (otherwise it would try to run inside itself)")
	}
	menu, dst := "/ip route", vpsAddr+"/32"
	switch {
	case vpsAddr == "":
		w("# wgdash does not know the VPS address: replace <VPS_PUBLIC_IP> below and in the peer above")
		dst = "<VPS_PUBLIC_IP>/32"
	case is6(vpsAddr):
		menu, dst = "/ipv6 route", vpsAddr+"/128"
	}
	for i, up := range o.uplinks {
		extra := ""
		if len(o.uplinks) > 1 {
			extra = fmt.Sprintf(" distance=%d", i+1)
			if _, err := netip.ParseAddr(up); err == nil {
				extra += " check-gateway=ping"
			}
		}
		w("%s add dst-address=%s gateway=%s%s %s", menu, dst, up, extra, c("VPS endpoint via "+up))
	}
	w("")
	w("# --- a regular WAN: member of the %s interface list, so your existing firewall rules apply to it", o.WANList)
	w(":if ([:len [/interface list find where name=%s]] = 0) do={/interface list add name=%s %s}", q(o.WANList), q(o.WANList), c(""))
	w("/interface list member add list=%s interface=%s %s", q(o.WANList), wg, c(""))
	w("")
	w("# --- all internet through the tunnel. Two /1 routes win over the ISP default route without")
	w("# changing it; routes to your LAN and to other private connections are more specific and still win.")
	w("/ip route add dst-address=0.0.0.0/1 gateway=%s %s", wg, c("internet via VPS"))
	w("/ip route add dst-address=128.0.0.0/1 gateway=%s %s", wg, c("internet via VPS"))
	if v6 {
		w("/ipv6 route add dst-address=2000::/3 gateway=%s %s", wg, c("internet via VPS"))
	}
	w("")
	w("# --- NAT: traffic leaves as the tunnel address %s; the VPS maps that to its public IP.", p.Address)
	w("# Placed first so that a src-nat rule written for the ISP uplink cannot rewrite it to the ISP address.")
	top("/ip firewall nat", fmt.Sprintf("chain=srcnat out-interface=%s action=masquerade %s", wg, c("")))
	if o.DMZHost != "" {
		w("/ip firewall nat add chain=dstnat in-interface=%s dst-address=%s src-address-list=!%s action=dst-nat to-addresses=%s %s",
			wg, p.Address, q("wgdash-"+wg), o.DMZHost, c("DMZ - all inbound IPv4 to "+o.DMZHost))
	}
	w("")
	pubList := q("wgdash-" + wg + "-public")
	w("# --- port forwards. Inbound connections from the internet arrive on %s addressed to %s", wg, p.Address)
	if pub4 != "" {
		w("# (the VPS forwards %s to it); LAN clients that open your services by their public name use", pub4)
		w("# %s itself. This list holds both, so one rule per service covers internet and LAN:", pub4)
	} else {
		w("# This list holds it, for use in your dst-nat rules:")
	}
	w("/ip firewall address-list add list=%s address=%s %s", pubList, p.Address, c("tunnel address - inbound via the VPS"))
	if pub4 != "" {
		w("/ip firewall address-list add list=%s address=%s %s", pubList, pub4, c("public IPv4 - as used from the LAN"))
	}
	w("#   /ip firewall nat add chain=dstnat dst-address-list=%s protocol=tcp dst-port=443 action=dst-nat to-addresses=192.168.88.10", pubList)
	w("# In existing rules, replace dst-address=<ISP address> with dst-address-list=%s.", pubList)
	w("# Keep your hairpin masquerade rule for clients in the same subnet as the server.")
	if o.KeepISPInbound {
		w("")
		w("# --- keep inbound on the ISP uplinks working: a connection that comes in on an uplink's own")
		w("# address is marked, and its replies leave through that uplink instead of the tunnel.")
		n := 0
		for _, up := range o.uplinks {
			if _, err := netip.ParseAddr(up); err == nil {
				w("# %s is a gateway address, so its interface is not known here: inbound on it is not kept.", up)
				w("# Give that uplink as an interface name to include it.")
				continue
			}
			n++
			tbl := fmt.Sprintf("%s-isp%d", wg, n)
			w("/routing table add name=%s fib %s", tbl, c("replies via "+up))
			w("/ip route add dst-address=0.0.0.0/0 gateway=%s routing-table=%s %s", up, tbl, c("replies via "+up))
			w("/ip firewall mangle add chain=prerouting in-interface=%s connection-state=new action=mark-connection new-connection-mark=%s passthrough=yes %s",
				up, q(tbl), c("came in on "+up))
			w("/ip firewall mangle add chain=prerouting in-interface=!%s connection-mark=%s action=mark-routing new-routing-mark=%s passthrough=no %s",
				up, q(tbl), tbl, c("replies via "+up))
			w("/ip firewall mangle add chain=output connection-mark=%s action=mark-routing new-routing-mark=%s passthrough=no %s",
				q(tbl), tbl, c("router's own replies via "+up))
			// one line: pasted scripts lose :local variables between lines
			w(":if ([:len [/ip firewall filter find where action=fasttrack-connection]] > 0) do={/ip firewall filter add chain=forward connection-mark=%s action=accept place-before=[:pick [/ip firewall filter find where action=fasttrack-connection] 0] %s}",
				q(tbl), c("keep "+up+" connections off fasttrack"))
		}
		if n == 0 {
			w("# (no uplink was given as an interface name, so nothing was added)")
		}
	}
	w("")
	w("# --- DNS: the router's own lookups now leave through the VPS. If names stop resolving, your ISP's")
	w("# resolvers refuse outside clients: /ip dns set servers=1.1.1.1,9.9.9.9")
	w("")
	w(":log info \"wgdash: %s configured (regular WAN)\"", wg)
}

func slicesWithout(l, remove []string) []string {
	out := []string{}
	for _, s := range l {
		keep := true
		for _, r := range remove {
			if s == r {
				keep = false
			}
		}
		if keep {
			out = append(out, s)
		}
	}
	return out
}
