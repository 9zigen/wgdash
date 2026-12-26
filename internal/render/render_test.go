package render

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/wgdash/wgdash/internal/store"
)

func ptr[T any](v T) *T { return &v }

var env0 = Env{WAN: "eth0", WANAddr4: "203.0.113.10", KeepTCP: []string{"22"}}

func newStore(t *testing.T) *store.Store {
	t.Helper()
	s, err := store.Open(filepath.Join(t.TempDir(), "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func net0(s *store.Store) store.Network { return s.Snapshot().Networks[0] }

func mustPeer(t *testing.T, s *store.Store, in store.PeerInput) *store.Peer {
	t.Helper()
	id, err := s.AddPeer(in)
	if err != nil {
		t.Fatal(err)
	}
	return s.Snapshot().Peer(id)
}

func netIn(n store.Network) store.NetworkInput {
	return store.NetworkInput{Name: n.Name, Iface: n.Iface, Port: n.Port, CIDR: n.CIDR, CIDR6: n.CIDR6,
		MTU: n.MTU, DNS: n.DNS, Egress: n.Egress, ExitPeerID: n.ExitPeerID, Isolate: n.Isolate}
}

func cmds(st *store.State) []string {
	var out []string
	for _, c := range RouteCommands(st) {
		out = append(out, strings.Join(c, " "))
	}
	return out
}

func TestAllocationAndFullTunnel(t *testing.T) {
	s := newStore(t)
	p := mustPeer(t, s, store.PeerInput{Name: ptr("phone"), NetworkID: ptr(net0(s).ID)})
	if p.Address != "10.8.0.2" {
		t.Fatalf("address = %s", p.Address)
	}
	st := s.Snapshot()
	conf := ClientConf(st, p, env0)
	for _, want := range []string{"AllowedIPs = 0.0.0.0/0, ::/0", "PrivateKey = " + p.PrivateKey, "PersistentKeepalive = 25"} {
		if !strings.Contains(conf, want) {
			t.Errorf("client conf missing %q:\n%s", want, conf)
		}
	}
	n := net0(s)
	if !strings.Contains(ServerConf(st, &n), "AllowedIPs = 10.8.0.2/32") {
		t.Error("server conf missing peer")
	}
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("Phone"), NetworkID: ptr(net0(s).ID)}); err == nil {
		t.Error("duplicate peer name accepted")
	}
	p2 := mustPeer(t, s, store.PeerInput{Name: ptr("laptop"), NetworkID: ptr(net0(s).ID)})
	if p2.Address != "10.8.0.3" {
		t.Fatalf("address = %s", p2.Address)
	}
}

func TestBringYourOwnKey(t *testing.T) {
	s := newStore(t)
	_, pub := store.GenKey()
	p := mustPeer(t, s, store.PeerInput{Name: ptr("x"), NetworkID: ptr(net0(s).ID), PublicKey: &pub})
	if !strings.Contains(ClientConf(s.Snapshot(), p, env0), "<YOUR_PRIVATE_KEY>") {
		t.Error("expected placeholder")
	}
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("y"), NetworkID: ptr(net0(s).ID), PublicKey: ptr("nope")}); err == nil {
		t.Error("expected invalid key error")
	}
}

func TestSiteToSiteAndSplit(t *testing.T) {
	s := newStore(t)
	nid := net0(s).ID
	site := mustPeer(t, s, store.PeerInput{Name: ptr("home"), NetworkID: &nid, RoutedSubnets: &[]string{"192.168.1.0/24"}})
	lap := mustPeer(t, s, store.PeerInput{Name: ptr("lap"), NetworkID: &nid, Routing: ptr("split")})
	st := s.Snapshot()
	if !slices.Contains(ServerAllowedIPs(st, site), "192.168.1.0/24") {
		t.Error("site subnet missing from server AllowedIPs")
	}
	if got := ClientAllowedIPs(st, lap); !slices.Equal(got, []string{"10.8.0.0/24", "192.168.1.0/24"}) {
		t.Errorf("split = %v", got)
	}
	if slices.Contains(ClientAllowedIPs(st, site), "192.168.1.0/24") {
		t.Error("site must not route its own subnet")
	}
	if !slices.Contains(cmds(st), "ip -4 route replace 192.168.1.0/24 dev wg0 proto 177") {
		t.Errorf("routes = %v", cmds(st))
	}
	if !strings.Contains(ClientConf(st, site, env0), "MASQUERADE") {
		t.Error("site conf should NAT")
	}
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("dup"), NetworkID: &nid, RoutedSubnets: &[]string{"192.168.1.128/25"}}); err == nil {
		t.Error("expected overlap error")
	}
}

func TestExitPeerPolicyRouting(t *testing.T) {
	s := newStore(t)
	n2id, err := s.AddNetwork(store.NetworkInput{Name: "via-home", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	ex := mustPeer(t, s, store.PeerInput{Name: ptr("homebox"), NetworkID: &n2id})
	cl := mustPeer(t, s, store.PeerInput{Name: ptr("phone"), NetworkID: &n2id})
	in := netIn(*s.Snapshot().Network(n2id))
	in.Egress, in.ExitPeerID = "peer", ex.ID
	if err := s.UpdateNetwork(n2id, in); err != nil {
		t.Fatal(err)
	}
	st := s.Snapshot()
	ex, cl = st.Peer(ex.ID), st.Peer(cl.ID)
	if !slices.Contains(ServerAllowedIPs(st, ex), "0.0.0.0/0") {
		t.Error("exit peer needs 0.0.0.0/0 on server")
	}
	if got := ClientAllowedIPs(st, ex); !slices.Equal(got, []string{"10.9.0.0/24"}) {
		t.Errorf("exit client AllowedIPs = %v", got)
	}
	if got := ClientAllowedIPs(st, cl); !slices.Equal(got, []string{"0.0.0.0/0", "::/0"}) {
		t.Errorf("client AllowedIPs = %v", got)
	}
	c := cmds(st)
	for _, want := range []string{
		"ip -4 route replace 0.0.0.0/0 dev wg1 table 51801 proto 177",
		"ip -4 rule add from 10.9.0.2/32 lookup main priority 20010",
		"ip -4 rule add from 10.9.0.0/24 lookup main suppress_prefixlength 0 priority 20011",
		"ip -4 rule add from 10.9.0.0/24 lookup 51801 priority 20012",
	} {
		if !slices.Contains(c, want) {
			t.Errorf("missing %q in %v", want, c)
		}
	}
	nft := NftRuleset(st, env0)
	for _, want := range []string{`iifname "wg1" oifname != { "wg0", "wg1" } drop`, `iifname "wg0" oifname "wg1" drop`} {
		if !strings.Contains(nft, want) {
			t.Errorf("nft missing %q", want)
		}
	}
	if err := s.DeletePeer(ex.ID); err == nil {
		t.Error("deleting an exit peer should fail")
	}
}

func TestLinksAndIsolation(t *testing.T) {
	s := newStore(t)
	a := net0(s)
	bid, err := s.AddNetwork(store.NetworkInput{Name: "b", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24", Egress: "none"})
	if err != nil {
		t.Fatal(err)
	}
	in := netIn(a)
	in.Isolate = true
	if err := s.UpdateNetwork(a.ID, in); err != nil {
		t.Fatal(err)
	}
	if err := s.SetLinks([][2]string{{a.ID, bid}}, nil); err != nil {
		t.Fatal(err)
	}
	p := mustPeer(t, s, store.PeerInput{Name: ptr("p"), NetworkID: &a.ID, Routing: ptr("split")})
	st := s.Snapshot()
	if got := ClientAllowedIPs(st, p); !slices.Equal(got, []string{"10.8.0.0/24", "10.9.0.0/24"}) {
		t.Errorf("split = %v", got)
	}
	nft := NftRuleset(st, env0)
	for _, want := range []string{
		`iifname "wg0" oifname "wg1" accept`,
		`iifname "wg0" oifname "wg0" ip daddr { 10.8.0.0/24 } drop`,
		`oifname "eth0" ip saddr { 10.8.0.0/24 } masquerade`,
	} {
		if !strings.Contains(nft, want) {
			t.Errorf("nft missing %q", want)
		}
	}
}

func TestOneWayLink(t *testing.T) {
	s := newStore(t)
	home := net0(s).ID
	guests, err := s.AddNetwork(store.NetworkInput{Name: "guests", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24", Egress: "none", Isolate: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetLinks(nil, [][2]string{{home, guests}}); err != nil {
		t.Fatal(err)
	}
	me := mustPeer(t, s, store.PeerInput{Name: ptr("me"), NetworkID: &home, Routing: ptr("split")})
	guest := mustPeer(t, s, store.PeerInput{Name: ptr("guest"), NetworkID: &guests, Routing: ptr("split")})
	other := mustPeer(t, s, store.PeerInput{Name: ptr("other"), NetworkID: &guests, Routing: ptr("split")})
	st := s.Snapshot()

	if got := Reaches(st)[me.ID]; !slices.Equal(got, []string{guest.ID, other.ID}) {
		t.Errorf("me reaches %v, want both guests", got)
	}
	if got := Reaches(st)[guest.ID]; len(got) != 0 {
		t.Errorf("a guest reaches %v, want nobody", got)
	}
	// the guest still needs the route, or its replies would leave outside the tunnel
	if got := ClientAllowedIPs(st, guest); !slices.Contains(got, "10.8.0.0/24") {
		t.Errorf("guest routes = %v, want the way back to 10.8.0.0/24", got)
	}

	nft := NftRuleset(st, env0)
	reply := strings.Index(nft, "ct state established,related accept")
	drop := strings.Index(nft, `iifname "wg1" oifname "wg0" drop`)
	if reply < 0 || drop < 0 || reply > drop {
		t.Errorf("replies must be accepted before the way back is dropped:\n%s", nft)
	}
	nftCheck(t, nft)
	if !strings.Contains(nft, `iifname "wg0" oifname "wg1" accept`) || strings.Contains(nft, `iifname "wg1" oifname "wg0" accept`) {
		t.Errorf("only wg0 may open connections:\n%s", nft)
	}
}

// A LAN device answers a masqueraded visitor directly. Anyone the gateway forgets to translate gets
// no reply, so the rules have to cover linked networks and the LANs behind their peers too.
func TestGatewayNATCoversLinkedNetworks(t *testing.T) {
	s := newStore(t)
	home := net0(s).ID
	sites, err := s.AddNetwork(store.NetworkInput{Name: "sites", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24", Egress: "none", Isolate: true})
	if err != nil {
		t.Fatal(err)
	}
	mustPeer(t, s, store.PeerInput{Name: ptr("router"), NetworkID: &home, RoutedSubnets: &[]string{"10.0.5.0/24"},
		PublicPrefixes: &[]string{"2001:db8:200::/56"}})
	mustPeer(t, s, store.PeerInput{Name: ptr("isolated"), NetworkID: &sites, RoutedSubnets: &[]string{"192.168.7.0/24"}})
	gw := mustPeer(t, s, store.PeerInput{Name: ptr("proxmox"), NetworkID: &sites, Routing: ptr("split"),
		RoutedSubnets: &[]string{"192.168.50.10/32"}})

	sources := func() []string {
		var up, down []string
		for _, l := range strings.Split(ClientConf(s.Snapshot(), gw, env0), "\n") {
			if !strings.Contains(l, "MASQUERADE") {
				continue
			}
			src := strings.Fields(l[strings.Index(l, "-s "):])[1]
			if strings.HasPrefix(l, "PostUp") {
				up = append(up, src)
			} else {
				down = append(down, src)
			}
		}
		if !slices.Equal(up, down) {
			t.Errorf("added for %v but removed for %v", up, down)
		}
		slices.Sort(up)
		return up
	}
	if got := sources(); !slices.Equal(got, []string{"10.9.0.0/24"}) {
		t.Errorf("unlinked: NAT for %v, want only its own network", got)
	}
	if err := s.SetLinks(nil, [][2]string{{home, sites}}); err != nil {
		t.Fatal(err)
	}
	if got := sources(); !slices.Equal(got, []string{"10.0.5.0/24", "10.8.0.0/24", "10.9.0.0/24"}) {
		t.Errorf("linked: NAT for %v, want both networks and the router's LAN", got)
	}
}

// A peer sends from its public prefix as well, and must not get to its neighbours that way.
func TestIsolationIgnoresTheSource(t *testing.T) {
	s := newStore(t)
	n := net0(s)
	in := netIn(n)
	in.Isolate, in.CIDR6 = true, "fd08::/64"
	if err := s.UpdateNetwork(n.ID, in); err != nil {
		t.Fatal(err)
	}
	mustPeer(t, s, store.PeerInput{Name: ptr("home"), NetworkID: &n.ID, PublicPrefixes: &[]string{"2001:db8:200::/56"}})
	nft := NftRuleset(s.Snapshot(), env0)
	nftCheck(t, nft)
	contains(t, nft, `iifname "wg0" oifname "wg0" ip6 daddr { fd08::/64 } drop`)
}

func TestIsolationCoversLANs(t *testing.T) {
	s := newStore(t)
	n := net0(s)
	in := netIn(n)
	in.Isolate = true
	if err := s.UpdateNetwork(n.ID, in); err != nil {
		t.Fatal(err)
	}
	mustPeer(t, s, store.PeerInput{Name: ptr("router"), NetworkID: &n.ID, RoutedSubnets: &[]string{"192.168.88.0/24", "fd88::/64"}})
	cam := mustPeer(t, s, store.PeerInput{Name: ptr("cam"), NetworkID: &n.ID, Routing: ptr("split")})
	st := s.Snapshot()

	nft := NftRuleset(st, env0)
	nftCheck(t, nft)
	contains(t, nft, `iifname "wg0" oifname "wg0" ip6 daddr { fd88::/64 } drop`)
	drop := strings.Index(nft, `iifname "wg0" oifname "wg0" ip daddr { 10.8.0.0/24, 192.168.88.0/24 } drop`)
	accept := strings.Index(nft, `iifname "wg0" oifname "wg0" accept`)
	if drop < 0 || drop > accept {
		t.Errorf("the LAN behind router is not isolated:\n%s", nft)
	}
	if got := ClientAllowedIPs(st, cam); !slices.Equal(got, []string{"10.8.0.0/24"}) {
		t.Errorf("cam routes = %v, want no route to a LAN it can't reach", got)
	}

	// peers of a linked network still get to that LAN
	b, err := s.AddNetwork(store.NetworkInput{Name: "b", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24", Egress: "none"})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetLinks(nil, [][2]string{{b, n.ID}}); err != nil {
		t.Fatal(err)
	}
	me := mustPeer(t, s, store.PeerInput{Name: ptr("me"), NetworkID: &b})
	if got := ClientAllowedIPs(s.Snapshot(), me); !slices.Contains(got, "192.168.88.0/24") {
		t.Errorf("me routes = %v, want the LAN behind router", got)
	}
}

func TestReachesNeedsRoutesBothWays(t *testing.T) {
	s := newStore(t)
	n := net0(s).ID
	a := mustPeer(t, s, store.PeerInput{Name: ptr("a"), NetworkID: &n, Routing: ptr("split")})
	custom := mustPeer(t, s, store.PeerInput{Name: ptr("custom"), NetworkID: &n, Routing: ptr("custom"), ClientAllowedIPs: &[]string{"172.16.0.0/16"}})
	if got := Reaches(s.Snapshot())[a.ID]; len(got) != 0 {
		t.Errorf("a reaches %v, but custom has no route back", got)
	}
	if err := s.UpdatePeer(custom.ID, store.PeerInput{ClientAllowedIPs: &[]string{a.Address + "/32"}}); err != nil {
		t.Fatal(err)
	}
	if got := Reaches(s.Snapshot())[a.ID]; !slices.Equal(got, []string{custom.ID}) {
		t.Errorf("a reaches %v, want custom", got)
	}
}

// The dashboard asks for this on every load. Count allocations rather than time, so the test says
// the same on any machine: they must grow with the peers, not with the pairs of peers.
func TestReachesScales(t *testing.T) {
	st := newStore(t).Snapshot()
	for i := range 200 {
		st.Peers = append(st.Peers, store.Peer{ID: strconv.Itoa(i), NetworkID: st.Networks[0].ID, Enabled: true,
			Routing: store.RoutingSplit, Address: fmt.Sprintf("10.8.0.%d", i+2)})
	}
	if got := len(Reaches(st)["0"]); got != 199 {
		t.Fatalf("peer 0 reaches %d peers, want 199", got)
	}
	if perPeer := testing.AllocsPerRun(1, func() { Reaches(st) }) / 200; perPeer > 100 {
		t.Errorf("%.0f allocations per peer: are routes worked out for every pair again?", perPeer)
	}
}

func TestIPv6AndRenumber(t *testing.T) {
	s := newStore(t)
	a := net0(s)
	p := mustPeer(t, s, store.PeerInput{Name: ptr("p"), NetworkID: &a.ID})
	in := netIn(a)
	in.CIDR, in.CIDR6 = "10.50.0.0/24", "fd00:50::/64"
	if err := s.UpdateNetwork(a.ID, in); err != nil {
		t.Fatal(err)
	}
	st := s.Snapshot()
	p = st.Peer(p.ID)
	if p.Address != "10.50.0.2" || p.Address6 != "fd00:50::2" {
		t.Fatalf("renumbered to %s / %s", p.Address, p.Address6)
	}
	if !strings.Contains(ClientConf(st, p, env0), "Address = 10.50.0.2/32, fd00:50::2/128") {
		t.Error("client conf address")
	}
}

func TestValidation(t *testing.T) {
	s := newStore(t)
	a := net0(s)
	if _, err := s.AddNetwork(store.NetworkInput{Name: "x", Iface: "wg0", Port: 1, CIDR: "10.1.0.0/24"}); err == nil {
		t.Error("duplicate iface accepted")
	}
	if _, err := s.AddNetwork(store.NetworkInput{Name: "x", Iface: "wg9", Port: 1, CIDR: "10.8.0.128/25"}); err == nil {
		t.Error("overlapping cidr accepted")
	}
	in := netIn(a)
	in.Egress = "peer"
	if err := s.UpdateNetwork(a.ID, in); err == nil {
		t.Error("egress=peer without exit peer accepted")
	}
	in = netIn(a)
	in.CIDR = "garbage"
	if err := s.UpdateNetwork(a.ID, in); err == nil {
		t.Error("bad cidr accepted")
	}
	// failed mutation must not change state
	if s.Snapshot().Networks[0].CIDR != "10.8.0.0/24" {
		t.Error("state changed after failed mutation")
	}
}

// nftCheck has the real nft parse the ruleset. That takes Linux and root, so elsewhere it lets the
// test pass unchecked; CI sets WGDASH_REQUIRE_NFT to make that a failure.
func nftCheck(t *testing.T, ruleset string) {
	t.Helper()
	unchecked := t.Logf
	if os.Getenv("WGDASH_REQUIRE_NFT") != "" {
		unchecked = t.Fatalf
	}
	if _, err := exec.LookPath("nft"); err != nil {
		unchecked("nft not installed: syntax not checked")
		return
	}
	cmd := exec.Command("nft", "-c", "-f", "-")
	cmd.Stdin = strings.NewReader(ruleset)
	if out, err := cmd.CombinedOutput(); err != nil {
		if strings.Contains(string(out), "Operation not permitted") {
			unchecked("nft -c needs root: syntax not checked")
			return
		}
		t.Fatalf("nft rejected ruleset: %s\n%s", out, ruleset)
	}
}

func contains(t *testing.T, hay string, wants ...string) {
	t.Helper()
	for _, w := range wants {
		if !strings.Contains(hay, w) {
			t.Errorf("missing %q in:\n%s", w, hay)
		}
	}
}

// Scenario 1: home router gets the VPS static IPv4 (all ports except the VPS's own) and a routed
// public IPv6 prefix – fully transparent, no NAT for IPv6.
func homeRouter(t *testing.T, s *store.Store) *store.Peer {
	t.Helper()
	nid := net0(s).ID
	return mustPeer(t, s, store.PeerInput{Name: ptr("home"), NetworkID: &nid, PublicIPv4: ptr("auto"),
		PublicPrefixes: &[]string{"2001:db8:200::/56"}, RoutedSubnets: &[]string{"192.168.1.0/24"}})
}

func TestScenarioHomeRouterStaticIP(t *testing.T) {
	s := newStore(t)
	h := homeRouter(t, s)
	st := s.Snapshot()
	h = st.Peer(h.ID)
	if got := ServerAllowedIPs(st, h); !slices.Contains(got, "2001:db8:200::/56") {
		t.Errorf("server AllowedIPs = %v", got)
	}
	if !slices.Contains(cmds(st), "ip -6 route replace 2001:db8:200::/56 dev wg0 proto 177") {
		t.Errorf("routes = %v", cmds(st))
	}
	nft := NftRuleset(st, env0)
	contains(t, nft,
		`ip daddr 203.0.113.10 tcp dport { 22 } return`,
		`ip daddr 203.0.113.10 udp dport { 51820 } return`,
		`iifname { "eth0", "wg0" } ip daddr 203.0.113.10 dnat ip to 10.8.0.2`,
		`oifname "eth0" ip saddr { 10.8.0.2/32, 192.168.1.0/24 } snat ip to 203.0.113.10`,
		`iifname "eth0" oifname "wg0" ip6 daddr { 2001:db8:200::/56 } accept`,
		`iifname "eth0" oifname { "wg0" } ct status dnat accept`,
		`iifname "eth0" oifname { "wg0" } drop`,
	)
	// public prefix must never be masqueraded
	for _, l := range strings.Split(nft, "\n") {
		if strings.Contains(l, "masquerade") && strings.Contains(l, "2001:db8:200") {
			t.Errorf("public prefix masqueraded: %s", l)
		}
	}
	if strings.Index(nft, "snat ip to") > strings.Index(nft, "masquerade") {
		t.Error("snat must come before masquerade")
	}
	conf := ClientConf(st, h, env0)
	contains(t, conf, "AllowedIPs = 0.0.0.0/0, ::/0", "Public IPv4 203.0.113.10", "Public prefix 2001:db8:200::/56", "ip6tables -I FORWARD")
	if Internet(st, h, env0) != "vps" {
		t.Errorf("internet = %s", Internet(st, h, env0))
	}
	nftCheck(t, nft)

	// passthrough requirements
	nid := net0(s).ID
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("x"), NetworkID: &nid, PublicIPv4: ptr("auto")}); err == nil {
		t.Error("second auto public IPv4 accepted")
	}
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("y"), NetworkID: &nid, Routing: ptr("split"),
		PublicPrefixes: &[]string{"2001:db8:300::/64"}}); err == nil {
		t.Error("public prefix with split routing accepted")
	}
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("z"), NetworkID: &nid,
		PublicPrefixes: &[]string{"2001:db8:200:10::/64"}}); err == nil {
		t.Error("overlapping public prefix accepted")
	}
}

// What the status says must be what the firewall does.
func TestInternetBlocked(t *testing.T) {
	s := newStore(t)
	nid := net0(s).ID
	all := &[]string{"0.0.0.0/0"}
	off := mustPeer(t, s, store.PeerInput{Name: ptr("off"), NetworkID: &nid, NoInternet: ptr(true),
		Routing: ptr("custom"), ClientAllowedIPs: all})
	on := mustPeer(t, s, store.PeerInput{Name: ptr("on"), NetworkID: &nid, Routing: ptr("custom"), ClientAllowedIPs: all})
	st := s.Snapshot()
	off, on = st.Peer(off.ID), st.Peer(on.ID)

	// custom routes still send everything into the tunnel, where the firewall drops it
	contains(t, NftRuleset(st, env0), `ip saddr { `+off.Address+`/32 } ip daddr != { 10.8.0.0/24 } drop`)
	if got := Internet(st, off, env0); got != "blocked" {
		t.Errorf("internet switched off: %s", got)
	}
	if got := Internet(st, on, env0); got != "vps" {
		t.Errorf("internet on: %s", got)
	}

	// without a WAN interface there is no NAT to leave through
	contains(t, NftRuleset(st, Env{}), `iifname "wg0" oifname != { "wg0" } drop`)
	if got := Internet(st, on, Env{}); got != "blocked" {
		t.Errorf("no WAN interface: %s", got)
	}
}

// Scenario 2: bridge two or more LANs, no internet through the VPN, routed (no NAT).
func TestScenarioLANBridge(t *testing.T) {
	s := newStore(t)
	bid, err := s.AddNetwork(store.NetworkInput{Name: "bridge", Iface: "wg1", Port: 51821, CIDR: "10.30.0.0/24", Egress: "none"})
	if err != nil {
		t.Fatal(err)
	}
	var sites []*store.Peer
	for i, lan := range []string{"192.168.10.0/24", "192.168.20.0/24", "192.168.30.0/24"} {
		sites = append(sites, mustPeer(t, s, store.PeerInput{Name: ptr(fmt.Sprintf("site%d", i)), NetworkID: &bid,
			RoutedSubnets: &[]string{lan}, SiteNAT: ptr(false)}))
	}
	st := s.Snapshot()
	a := st.Peer(sites[0].ID)
	if got := ClientAllowedIPs(st, a); !slices.Equal(got, []string{"10.30.0.0/24", "192.168.20.0/24", "192.168.30.0/24"}) {
		t.Errorf("site AllowedIPs = %v", got)
	}
	if EffectiveRouting(st, a) != "split" || Internet(st, a, env0) != "local" {
		t.Errorf("routing=%s internet=%s", EffectiveRouting(st, a), Internet(st, a, env0))
	}
	if got := Reaches(st)[a.ID]; len(got) != 2 {
		t.Errorf("reaches = %v", got)
	}
	conf := ClientConf(st, a, env0)
	if strings.Contains(conf, "MASQUERADE") {
		t.Error("routed site must not NAT")
	}
	contains(t, conf, "iptables -I FORWARD -i %i -j ACCEPT")
	nft := NftRuleset(st, env0)
	contains(t, nft, `iifname "wg1" oifname != { "wg0", "wg1" } drop`, `iifname "wg1" oifname "wg1" accept`)
	if strings.Contains(nft, "192.168.10.0/24 } masquerade") {
		t.Error("bridge subnets must not be masqueraded")
	}
	nftCheck(t, nft)
}

// Scenario 3: one network – home router with the static IP + IPv6, plus sites bridged without internet.
func TestScenarioCombination(t *testing.T) {
	s := newStore(t)
	h := homeRouter(t, s)
	nid := net0(s).ID
	site := mustPeer(t, s, store.PeerInput{Name: ptr("office"), NetworkID: &nid, NoInternet: ptr(true),
		RoutedSubnets: &[]string{"192.168.20.0/24", "fd20::/64"}, SiteNAT: ptr(false)})
	phone := mustPeer(t, s, store.PeerInput{Name: ptr("phone"), NetworkID: &nid})
	st := s.Snapshot()
	site, h, phone = st.Peer(site.ID), st.Peer(h.ID), st.Peer(phone.ID)

	// site: full tunnel requested by default but no internet -> split, sees home LAN + public prefix
	if got := ClientAllowedIPs(st, site); !slices.Equal(got, []string{"10.8.0.0/24", "192.168.1.0/24", "2001:db8:200::/56"}) {
		t.Errorf("site AllowedIPs = %v", got)
	}
	if !slices.Contains(Reaches(st)[site.ID], h.ID) || !slices.Contains(Reaches(st)[h.ID], site.ID) {
		t.Error("home and office should reach each other")
	}
	if Internet(st, phone, env0) != "vps" || Internet(st, site, env0) != "local" {
		t.Errorf("internet phone=%s site=%s", Internet(st, phone, env0), Internet(st, site, env0))
	}
	nft := NftRuleset(st, env0)
	contains(t, nft,
		`iifname "wg0" ip saddr { 10.8.0.3/32, 192.168.20.0/24 } ip daddr != { 10.8.0.0/24, 192.168.1.0/24, 192.168.20.0/24 } drop`,
		`iifname "wg0" ip6 saddr { fd20::/64 } ip6 daddr != { 2001:db8:200::/56, fd20::/64 } drop`,
		`dnat ip to 10.8.0.2`,
	)
	nftCheck(t, nft)

	// a peer in a no-internet network can't get passthrough
	bid, _ := s.AddNetwork(store.NetworkInput{Name: "b", Iface: "wg1", Port: 51821, CIDR: "10.30.0.0/24", Egress: "none"})
	if _, err := s.AddPeer(store.PeerInput{Name: ptr("p"), NetworkID: &bid, PublicPrefixes: &[]string{"2001:db8:400::/64"}}); err == nil {
		t.Error("passthrough in egress=none network accepted")
	}
}

func TestNftSyntax(t *testing.T) {
	s := newStore(t)
	nid := net0(s).ID
	mustPeer(t, s, store.PeerInput{Name: ptr("home"), NetworkID: &nid, RoutedSubnets: &[]string{"192.168.1.0/24, fd77::/64"}})
	if _, err := s.AddNetwork(store.NetworkInput{Name: "b", Iface: "wg1", Port: 51821, CIDR: "10.9.0.0/24", CIDR6: "fd09::/64", Isolate: true}); err != nil {
		t.Fatal(err)
	}
	nftCheck(t, NftRuleset(s.Snapshot(), env0))
}

// VPN-only dashboard: its port is accepted only from the tunnels and loopback.
func TestDashboardVPNOnlyFirewall(t *testing.T) {
	s := newStore(t)
	env := env0
	env.DashPort = 8080
	if strings.Contains(NftRuleset(s.Snapshot(), env), "chain input") {
		t.Fatal("input chain present although the dashboard is not VPN-only")
	}
	in := netIn(net0(s))
	in.CIDR6 = "fd00:8::/64"
	if err := s.UpdateNetwork(net0(s).ID, in); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateSettings(store.SettingsInput{DashboardAccess: ptr(store.AccessVPN)}); err != nil {
		t.Fatal(err)
	}
	rs := NftRuleset(s.Snapshot(), env)
	contains(t, rs,
		`tcp dport 8080 ip daddr { 10.8.0.1 } iifname != { "lo", "wg0" } drop`,
		`tcp dport 8080 ip6 daddr { fd00:8::1 } iifname != { "lo", "wg0" } drop`)
	nftCheck(t, rs)
}

// Host firewall: everything addressed to the VPS is dropped unless it is let in, and SSH,
// WireGuard and the dashboard (where it is meant to be reachable) always are.
func TestHostFirewall(t *testing.T) {
	s := newStore(t)
	env := env0
	env.DashPort, env.DashTLS, env.SSHPorts = 8080, true, []string{"2222"}
	if strings.Contains(NftRuleset(s.Snapshot(), env), "policy drop") {
		t.Fatal("the host firewall is on by default")
	}
	if err := s.UpdateHost(store.HostSettings{Firewall: true, SSHGuard: true, OpenPorts: []string{"tcp/443, udp/5000-5010", "tcp/443"}}); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateSettings(store.SettingsInput{DashboardAccess: ptr(store.AccessVPN)}); err != nil {
		t.Fatal(err)
	}
	st := s.Snapshot()
	if got := st.Settings.Host.OpenPorts; !slices.Equal(got, []string{"tcp/443", "udp/5000-5010"}) {
		t.Fatalf("open ports = %v", got)
	}
	rs := NftRuleset(st, env)
	contains(t, rs,
		"hook input priority filter - 5; policy drop;",
		"ct state established,related accept",
		`iifname "lo" accept`,
		"icmpv6 type != echo-request accept",
		`iifname != { "wg0" } tcp dport { 2222 } ct state new add @ssh_guard4 { ip saddr limit rate over 10/minute burst 10 packets } drop`,
		"tcp dport { 2222 } accept",
		"tcp dport { 443 } accept",
		"udp dport { 51820, 5000-5010 } accept",
		`iifname { "wg0" } tcp dport 8080 accept`)
	if strings.Contains(rs, "tcp dport { 8080") || strings.Contains(rs, `iifname { "wg0" } accept`) {
		t.Fatalf("the dashboard port or the whole VPN is open:\n%s", rs)
	}
	nftCheck(t, rs)

	// no SSH port known: 22 stays open rather than nothing; a public bind opens the dashboard port
	env.SSHPorts, env.DashPublicBind = nil, true
	if err := s.UpdateHost(store.HostSettings{Firewall: true, TrustVPN: true}); err != nil {
		t.Fatal(err)
	}
	rs = NftRuleset(s.Snapshot(), env)
	contains(t, rs, "tcp dport { 22 } accept", "tcp dport { 8080 } accept", `iifname { "wg0" } accept`)
	if strings.Contains(rs, "ssh_guard") {
		t.Fatal("SSH guard rendered although it is off")
	}
	nftCheck(t, rs)
	if err := s.UpdateHost(store.HostSettings{OpenPorts: []string{"tcp/99999"}}); err == nil {
		t.Fatal("invalid open port accepted")
	}
}

// The dashboard's public ports stay on the VPS when its IPv4 goes to a peer, whether or not
// anything listens on them yet: the listeners start after the rules are written.
func TestKeepPortsDashboard(t *testing.T) {
	s := newStore(t)
	env := env0
	env.KeepTCP, env.DashPort = nil, 8080
	if tcp, _ := KeepPorts(s.Snapshot(), env); slices.Contains(tcp, "443") || slices.Contains(tcp, "8080") {
		t.Fatalf("dashboard on localhost only: %v", tcp)
	}
	if err := s.UpdateSettings(store.SettingsInput{DashboardAccess: ptr(store.AccessPublic)}); err != nil {
		t.Fatal(err)
	}
	env.DashTLS = true
	if tcp, _ := KeepPorts(s.Snapshot(), env); !slices.Contains(tcp, "443") {
		t.Fatalf("Internet access: port 443 would be forwarded to the peer: %v", tcp)
	}
	env.DashPublicBind = true
	if tcp, _ := KeepPorts(s.Snapshot(), env); !slices.Contains(tcp, "8080") {
		t.Fatalf("public WGDASH_BIND: its port would be forwarded to the peer: %v", tcp)
	}
}
