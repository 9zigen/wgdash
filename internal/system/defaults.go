package system

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/9zigen/wgdash/internal/store"
)

// Defaults is the interface name, UDP port and subnet for the first network of a new install.
type Defaults struct {
	Iface string
	Port  int
	CIDR  string
	// Notes says, in sentences for the admin, what on this host made wgdash move away from
	// its usual wg0 / 51820 / 10.8.0.0/24. Empty when nothing was in the way.
	Notes []string
}

type hostUse struct {
	ifaces map[string]bool
	ports  map[int]bool
	nets   []netip.Prefix
	wg     []string // existing WireGuard interfaces and wg-quick configs, for the notes
}

// pickDefaults chooses the first free wgN, the first free UDP port from 51820 up and the
// first 10.N.0.0/24 (from 10.8) that overlaps nothing in use.
func pickDefaults(u hostUse) Defaults {
	d := Defaults{Iface: store.DefaultIface, Port: store.DefaultPort, CIDR: store.DefaultCIDR}
	for i := 0; i < 100; i++ {
		if name := "wg" + strconv.Itoa(i); !u.ifaces[name] {
			d.Iface = name
			break
		}
	}
	for p := store.DefaultPort; p < store.DefaultPort+100; p++ {
		if !u.ports[p] {
			d.Port = p
			break
		}
	}
	for n := 8; n < 250; n++ {
		c := netip.MustParsePrefix(fmt.Sprintf("10.%d.0.0/24", n))
		free := true
		for _, used := range u.nets {
			free = free && !c.Overlaps(used)
		}
		if free {
			d.CIDR = c.String()
			break
		}
	}
	if d.Iface != store.DefaultIface || d.Port != store.DefaultPort || d.CIDR != store.DefaultCIDR {
		if len(u.wg) > 0 {
			d.Notes = append(d.Notes, fmt.Sprintf("This server already has WireGuard set up (%s). wgdash leaves it untouched.",
				strings.Join(u.wg, ", ")))
		}
		d.Notes = append(d.Notes, fmt.Sprintf("wgdash's first network uses interface %s, UDP port %d and subnet %s, so it does not collide with what is already here.",
			d.Iface, d.Port, d.CIDR))
	}
	return d
}

// FreeDefaults inspects the host: live interfaces, addresses, routes and UDP sockets, and
// wg-quick configs in /etc/wireguard (a tunnel that is down now still owns its name and port).
func (s *System) FreeDefaults() Defaults {
	u := hostUse{ifaces: map[string]bool{}, ports: map[int]bool{}}
	if s.DryRun {
		return pickDefaults(u)
	}
	seen := map[string]bool{}
	note := func(name string) {
		if !seen[name] {
			seen[name] = true
			u.wg = append(u.wg, name)
		}
	}

	if out, err := run("", "ip", "-j", "-d", "link", "show"); err == nil {
		var links []struct {
			Name string `json:"ifname"`
			Info struct {
				Kind string `json:"info_kind"`
			} `json:"linkinfo"`
		}
		_ = json.Unmarshal([]byte(out), &links)
		for _, l := range links {
			u.ifaces[l.Name] = true
			if l.Info.Kind == "wireguard" {
				note(l.Name)
			}
		}
	}
	if out, err := run("", "ip", "-j", "addr", "show"); err == nil {
		var links []struct {
			AddrInfo []struct {
				Local     string `json:"local"`
				PrefixLen int    `json:"prefixlen"`
			} `json:"addr_info"`
		}
		_ = json.Unmarshal([]byte(out), &links)
		for _, l := range links {
			for _, a := range l.AddrInfo {
				if addr, err := netip.ParseAddr(a.Local); err == nil && addr.Is4() {
					if p, err := addr.Prefix(a.PrefixLen); err == nil {
						u.nets = append(u.nets, p)
					}
				}
			}
		}
	}
	if out, err := run("", "ip", "-j", "-4", "route", "show"); err == nil {
		var routes []struct {
			Dst string `json:"dst"`
		}
		_ = json.Unmarshal([]byte(out), &routes)
		for _, r := range routes {
			// the default route overlaps everything and says nothing about what is in use
			if p, err := netip.ParsePrefix(r.Dst); err == nil && p.Bits() > 0 {
				u.nets = append(u.nets, p)
			} else if a, err := netip.ParseAddr(r.Dst); err == nil {
				u.nets = append(u.nets, netip.PrefixFrom(a, a.BitLen()))
			}
		}
	}
	if out, err := run("", "ss", "-Hlun"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			if f := strings.Fields(line); len(f) >= 5 {
				if i := strings.LastIndex(f[4], ":"); i >= 0 {
					if p, err := strconv.Atoi(f[4][i+1:]); err == nil {
						u.ports[p] = true
					}
				}
			}
		}
	}
	confs, _ := filepath.Glob("/etc/wireguard/*.conf")
	for _, c := range confs {
		name := strings.TrimSuffix(filepath.Base(c), ".conf")
		u.ifaces[name] = true
		note(name)
		b, err := os.ReadFile(c)
		if err != nil {
			continue
		}
		port, nets := parseWGQuick(string(b))
		if port > 0 {
			u.ports[port] = true
		}
		u.nets = append(u.nets, nets...)
	}
	return pickDefaults(u)
}

// parseWGQuick reads the ListenPort and the IPv4 Address networks from a wg-quick config.
func parseWGQuick(conf string) (port int, nets []netip.Prefix) {
	for _, line := range strings.Split(conf, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		v, _, _ = strings.Cut(v, "#")
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "listenport":
			port, _ = strconv.Atoi(strings.TrimSpace(v))
		case "address":
			for _, a := range strings.Split(v, ",") {
				if p, err := netip.ParsePrefix(strings.TrimSpace(a)); err == nil && p.Addr().Is4() {
					nets = append(nets, p.Masked())
				}
			}
		}
	}
	return
}
