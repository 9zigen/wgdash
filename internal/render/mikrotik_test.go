package render

import (
	"strings"
	"testing"

	"github.com/9zigen/wgdash/internal/store"
)

func TestMikroTikInboundMode(t *testing.T) {
	s := newStore(t)
	h := homeRouter(t, s)
	nid := net0(s).ID
	mustPeer(t, s, store.PeerInput{Name: ptr("office"), NetworkID: &nid, NoInternet: ptr(true), RoutedSubnets: &[]string{"192.168.20.0/24"}})
	st := s.Snapshot()
	h = st.Peer(h.ID)
	script, err := MikroTikScript(st, h, env0, MikroTikOpts{})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script,
		// cleanup of a previous run first, scoped to our tag
		`/interface wireguard remove [find where comment~"^wgdash wg-vps(:|\$)"]`,
		`/interface wireguard add name=wg-vps listen-port=13232 mtu=1420 private-key="`+h.PrivateKey+`" comment="wgdash wg-vps"`,
		`endpoint-port=51820 allowed-address=0.0.0.0/0,::/0 persistent-keepalive=25s comment="wgdash wg-vps: VPS"`,
		`/ip address add address=10.8.0.2/24 interface=wg-vps`,
		`/ipv6 address add address=2001:db8:200::1/64 interface=bridge advertise=yes`,
		`/ip route add dst-address=192.168.20.0/24 gateway=wg-vps`, // other site reachable
		`/routing table add name=wg-vps fib`,
		`/ip route add dst-address=0.0.0.0/0 gateway=wg-vps routing-table=wg-vps`,
		`/ipv6 route add dst-address=::/0 gateway=wg-vps routing-table=wg-vps`,
		`/routing rule add dst-address=192.168.0.0/16 action=lookup table=main`,
		`/routing rule add src-address=10.8.0.2/32 action=lookup table=wg-vps`,
		`/routing rule add src-address=2001:db8:200::/56 action=lookup table=wg-vps`,
		`new-connection-mark="wg-vps-in"`, `new-routing-mark=wg-vps`,
		`action=fasttrack-connection]] > 0) do={`,
		`out-interface=wg-vps dst-address-list=!"wgdash-wg-vps" action=masquerade`,
		`connection-nat-state=dstnat action=accept`,
	)
	// test mode must not move the LAN's internet
	if strings.Contains(script, `comment="wgdash wg-vps: LAN"`) {
		t.Error("inbound mode must not add a LAN routing rule")
	}
	if strings.Contains(script, "transparent IPv6 inbound") {
		t.Error("IPv6 inbound must be opt-in")
	}
	// own public prefix is not a "VPN destination"
	if strings.Contains(script, `address-list add list="wgdash-wg-vps" address=2001:db8:200::/56`) {
		t.Error("own public prefix listed as VPN destination")
	}
	// existing setup untouched: never a bare remove or a main-table default route
	for _, l := range strings.Split(script, "\n") {
		if !strings.HasPrefix(l, "#") && strings.Contains(l, "remove") && !strings.Contains(l, `comment~"^wgdash wg-vps`) {
			t.Errorf("unscoped remove: %s", l)
		}
		if strings.Contains(l, "dst-address=0.0.0.0/0") && !strings.Contains(l, "routing-table=wg-vps") {
			t.Errorf("default route in main table: %s", l)
		}
		for _, r := range l {
			if r > 127 {
				t.Errorf("non-ASCII in script: %s", l)
				break
			}
		}
	}
	rm, _ := MikroTikRemoveScript(h, MikroTikOpts{})
	contains(t, rm, `/routing rule remove [find where comment~"^wgdash wg-vps(:|\$)"]`)
}

func TestMikroTikFullModeAndOptions(t *testing.T) {
	s := newStore(t)
	h := homeRouter(t, s)
	st := s.Snapshot()
	h = st.Peer(h.ID)
	script, err := MikroTikScript(st, h, env0, MikroTikOpts{Mode: "full", Iface: "wg-ext", ListenPort: 13240,
		LANIface: "bridge-lan", IPv6Inbound: true, DMZHost: "192.168.1.10"})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script,
		`/routing rule add src-address=192.168.1.0/24 action=lookup table=wg-ext comment="wgdash wg-ext: LAN"`, // from routed_subnets
		`listen-port=13240`,
		`out-interface=bridge-lan connection-state=new action=accept comment="wgdash wg-ext: transparent IPv6 inbound"`,
		`action=dst-nat to-addresses=192.168.1.10`,
	)
	for _, bad := range []MikroTikOpts{{Mode: "x"}, {Iface: "bad name"}, {DMZHost: "::1"}, {LANSubnets: []string{"fd00::/64"}}} {
		if _, err := MikroTikScript(st, h, env0, bad); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
	// full mode without any LAN subnet
	nid := net0(s).ID
	bare := mustPeer(t, s, store.PeerInput{Name: ptr("bare"), NetworkID: &nid})
	if _, err := MikroTikScript(s.Snapshot(), bare, env0, MikroTikOpts{Mode: "full"}); err == nil {
		t.Error("full mode without LAN subnets accepted")
	}
}

// WAN mode: the tunnel is a regular uplink. The router's own firewall and NAT apply to it.
func TestMikroTikWANMode(t *testing.T) {
	s := newStore(t)
	h := homeRouter(t, s)
	if err := s.UpdateSettings(store.SettingsInput{Endpoint: ptr("vpn.example.com")}); err != nil {
		t.Fatal(err)
	}
	st := s.Snapshot()
	h = st.Peer(h.ID)
	script, err := MikroTikScript(st, h, env0, MikroTikOpts{Mode: "wan"})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script,
		// a hostname could not be resolved before the tunnel is up: the address is used
		`endpoint-address="203.0.113.10" endpoint-port=51820`,
		// the tunnel's own packets stay on the ISP uplink
		`/ip route add dst-address=203.0.113.10/32 gateway=pppoe-out1 comment="wgdash wg-vps: VPS endpoint via pppoe-out1"`,
		`/interface list member add list="WAN" interface=wg-vps comment="wgdash wg-vps"`,
		`/ip route add dst-address=0.0.0.0/1 gateway=wg-vps`,
		`/ip route add dst-address=128.0.0.0/1 gateway=wg-vps`,
		`/ipv6 route add dst-address=2000::/3 gateway=wg-vps`,
		`/ip firewall nat add chain=srcnat out-interface=wg-vps action=masquerade comment="wgdash wg-vps" place-before=[:pick [/ip firewall nat find where !dynamic] 0]`,
		`/ipv6 address add address=2001:db8:200::1/64 interface=bridge advertise=yes`,
	)
	// none of the machinery of the other modes, and the ISP default route is left alone
	for _, bad := range []string{"/routing table add", "/routing rule add", "mark-connection", "/ip firewall filter add",
		"dst-address=0.0.0.0/0", "dst-address=::/0"} {
		if strings.Contains(script, bad) {
			t.Errorf("WAN mode must not contain %q", bad)
		}
	}
	for _, l := range strings.Split(script, "\n") {
		if !strings.HasPrefix(l, "#") && strings.Contains(l, "remove") && !strings.Contains(l, `comment~"^wgdash wg-vps`) {
			t.Errorf("unscoped remove: %s", l)
		}
		for _, r := range l {
			if r > 127 {
				t.Errorf("non-ASCII in script: %s", l)
				break
			}
		}
	}
	rm, _ := MikroTikRemoveScript(h, MikroTikOpts{Mode: "wan"})
	contains(t, rm, `/interface list member remove [find where comment~"^wgdash wg-vps(:|\$)"]`)

	// custom names, and a DMZ host
	script, err = MikroTikScript(st, h, env0, MikroTikOpts{Mode: "wan", WANList: "internet", ISPIface: "ether1", DMZHost: "192.168.1.10"})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script, `gateway=ether1`, `list="internet" interface=wg-vps`, `action=dst-nat to-addresses=192.168.1.10`)
	if _, err := MikroTikScript(st, h, env0, MikroTikOpts{Mode: "wan", ISPIface: "ether1;reboot"}); err == nil {
		t.Error("bad ISP interface name accepted")
	}

	// several uplinks: the tunnel fails over between them, in the order given
	script, err = MikroTikScript(st, h, env0, MikroTikOpts{Mode: "wan", ISPIface: "pppoe-out1, 192.168.100.1 lte1"})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script,
		`/ip route add dst-address=203.0.113.10/32 gateway=pppoe-out1 distance=1 comment="wgdash wg-vps: VPS endpoint via pppoe-out1"`,
		`/ip route add dst-address=203.0.113.10/32 gateway=192.168.100.1 distance=2 check-gateway=ping comment="wgdash wg-vps: VPS endpoint via 192.168.100.1"`,
		`/ip route add dst-address=203.0.113.10/32 gateway=lte1 distance=3 comment="wgdash wg-vps: VPS endpoint via lte1"`,
	)
	if _, err := MikroTikScript(st, h, env0, MikroTikOpts{Mode: "wan", ISPIface: "a b c d e"}); err == nil {
		t.Error("five uplinks accepted")
	}

	// the public address list covers inbound via the VPS and LAN clients using the public IP
	contains(t, script,
		`/ip firewall address-list add list="wgdash-wg-vps-public" address=10.8.0.2`,
		`/ip firewall address-list add list="wgdash-wg-vps-public" address=203.0.113.10`,
	)
	if strings.Contains(script, "mark-connection") {
		t.Error("ISP inbound rules must be opt-in")
	}

	// keeping inbound on the ISP uplinks: replies go back out the uplink they arrived on
	script, err = MikroTikScript(st, h, env0, MikroTikOpts{Mode: "wan", ISPIface: "pppoe-out1, 192.168.100.1, lte1", KeepISPInbound: true})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script,
		`/routing table add name=wg-vps-isp1 fib comment="wgdash wg-vps: replies via pppoe-out1"`,
		`/ip route add dst-address=0.0.0.0/0 gateway=pppoe-out1 routing-table=wg-vps-isp1`,
		`chain=prerouting in-interface=pppoe-out1 connection-state=new action=mark-connection new-connection-mark="wg-vps-isp1" passthrough=yes`,
		`chain=prerouting in-interface=!pppoe-out1 connection-mark="wg-vps-isp1" action=mark-routing new-routing-mark=wg-vps-isp1 passthrough=no`,
		`chain=output connection-mark="wg-vps-isp1" action=mark-routing new-routing-mark=wg-vps-isp1`,
		`connection-mark="wg-vps-isp1" action=accept place-before=[:pick [/ip firewall filter find where action=fasttrack-connection] 0]`,
		`/routing table add name=wg-vps-isp2 fib comment="wgdash wg-vps: replies via lte1"`,
		`# 192.168.100.1 is a gateway address`,
	)
	// the only main-table default routes are still the user's own
	for _, l := range strings.Split(script, "\n") {
		if strings.Contains(l, "dst-address=0.0.0.0/0") && !strings.Contains(l, "routing-table=wg-vps-isp") {
			t.Errorf("default route outside the reply tables: %s", l)
		}
	}

	// without a known VPS address the script says what to fill in
	script, _ = MikroTikScript(st, h, Env{WAN: "eth0"}, MikroTikOpts{Mode: "wan"})
	contains(t, script, `replace <VPS_PUBLIC_IP>`, `/ip route add dst-address=<VPS_PUBLIC_IP>/32 gateway=pppoe-out1`)
}

// Site mode: only the VPN networks go through the tunnel; the internet side is untouched.
func TestMikroTikSiteMode(t *testing.T) {
	s := newStore(t)
	bid, err := s.AddNetwork(store.NetworkInput{Name: "bridge", Iface: "wg1", Port: 51821, CIDR: "10.30.0.0/24", Egress: "none"})
	if err != nil {
		t.Fatal(err)
	}
	site := func(name, lan string, nat bool) *store.Peer {
		in := store.PeerInput{Name: ptr(name), NetworkID: &bid, Routing: ptr("split"), NoInternet: ptr(true), SiteNAT: ptr(nat)}
		if lan != "" {
			in.RoutedSubnets = &[]string{lan}
		}
		return mustPeer(t, s, in)
	}
	a := site("site-a", "192.168.10.0/24", false)
	site("site-b", "192.168.30.0/24", false)
	st := s.Snapshot()
	script, err := MikroTikScript(st, st.Peer(a.ID), env0, MikroTikOpts{Mode: "site"})
	if err != nil {
		t.Fatal(err)
	}
	contains(t, script,
		// the tunnel carries the bridge network and the other site's LAN, nothing else
		`allowed-address=10.30.0.0/24,192.168.30.0/24 persistent-keepalive=25s`,
		`/ip address add address=10.30.0.2/24 interface=wg-vps`,
		`/ip route add dst-address=192.168.30.0/24 gateway=wg-vps`,
		`/ip firewall address-list add list="wgdash-wg-vps" address=192.168.30.0/24`,
		`chain=srcnat out-interface=wg-vps dst-address-list="wgdash-wg-vps" action=accept`,
		`chain=forward in-interface=wg-vps src-address-list="wgdash-wg-vps" action=accept`,
		`chain=forward out-interface=wg-vps dst-address-list="wgdash-wg-vps" action=accept`,
		`chain=input in-interface=wg-vps src-address-list="wgdash-wg-vps" protocol=icmp action=accept`,
	)
	// nothing that belongs to the internet-facing modes
	for _, bad := range []string{"0.0.0.0/0", "0.0.0.0/1", "/routing table add", "/routing rule add", "mark-", "action=drop",
		"action=masquerade", "interface list member add", "192.168.10.0/24"} {
		if strings.Contains(script, bad) {
			t.Errorf("site mode must not contain %q", bad)
		}
	}
	for _, l := range strings.Split(script, "\n") {
		for _, r := range l {
			if r > 127 {
				t.Errorf("non-ASCII in script: %s", l)
				break
			}
		}
	}

	// "Masquerade (NAT)" on the peer: the other sites enter this LAN as the router
	c := site("site-c", "192.168.40.0/24", true)
	st = s.Snapshot()
	script, _ = MikroTikScript(st, st.Peer(c.ID), env0, MikroTikOpts{Mode: "site"})
	contains(t, script, `chain=srcnat src-address-list="wgdash-wg-vps" out-interface=!wg-vps action=masquerade`,
		`chain=srcnat out-interface=wg-vps dst-address-list="wgdash-wg-vps" action=accept`)

	// a peer without an announced LAN can only reach the sites as the router itself
	d := site("site-d", "", false)
	st = s.Snapshot()
	script, _ = MikroTikScript(st, st.Peer(d.ID), env0, MikroTikOpts{Mode: "site"})
	contains(t, script, `chain=srcnat out-interface=wg-vps action=masquerade`)
	if strings.Contains(script, "action=accept comment=\"wgdash wg-vps: no NAT") {
		t.Error("no-NAT rule added although the LAN is not announced")
	}

	// a home router asked for site mode is told the public addresses are not set up
	nid := net0(s).ID
	h := mustPeer(t, s, store.PeerInput{Name: ptr("home"), NetworkID: &nid, PublicIPv4: ptr("auto"), RoutedSubnets: &[]string{"192.168.1.0/24"}})
	st = s.Snapshot()
	script, _ = MikroTikScript(st, st.Peer(h.ID), env0, MikroTikOpts{Mode: "site"})
	contains(t, script, `site mode does not set up those public addresses`)
}
