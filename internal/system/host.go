package system

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/9zigen/wireguard-vps/internal/render"
	"github.com/9zigen/wireguard-vps/internal/store"
)

// This file looks after the VPS itself: which ports sshd uses (the host firewall never closes
// them), kernel network hardening, and a read-only audit of the usual weak spots.

// ------------------------------------------------------------------------- sshd

// sshdConfig returns the effective sshd settings (lower-case keyword -> values).
// `sshd -T` is exact; when it cannot run, the config files are read with sshd's own rule that
// the first value of a keyword wins.
func sshdConfig() map[string][]string {
	conf := map[string][]string{}
	for _, bin := range []string{"/usr/sbin/sshd", "sshd"} {
		if out, err := run("", bin, "-T"); err == nil && strings.Contains(out, "port ") {
			parseSSHD(conf, out, true)
			return conf
		}
	}
	var read func(path string, depth int)
	read = func(path string, depth int) {
		b, err := os.ReadFile(path)
		if err != nil || depth > 4 {
			return
		}
		for _, line := range strings.Split(string(b), "\n") {
			f := strings.Fields(strings.ReplaceAll(line, "=", " "))
			if len(f) < 2 || strings.HasPrefix(f[0], "#") {
				continue
			}
			switch strings.ToLower(f[0]) {
			case "match": // the rest of the file is conditional
				return
			case "include":
				for _, pat := range f[1:] {
					if !filepath.IsAbs(pat) {
						pat = filepath.Join("/etc/ssh", pat)
					}
					files, _ := filepath.Glob(pat)
					slices.Sort(files)
					for _, inc := range files {
						read(inc, depth+1)
					}
				}
			default:
				parseSSHD(conf, line, false)
			}
		}
	}
	read("/etc/ssh/sshd_config", 0)
	return conf
}

// parseSSHD adds settings from text. Port and ListenAddress may repeat; for everything else
// the first value wins (unless all is set: `sshd -T` prints each keyword once).
func parseSSHD(conf map[string][]string, text string, all bool) {
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(strings.ReplaceAll(line, "=", " "))
		if len(f) < 2 || strings.HasPrefix(f[0], "#") {
			continue
		}
		k := strings.ToLower(f[0])
		if _, seen := conf[k]; seen && !all && k != "port" && k != "listenaddress" {
			continue
		}
		conf[k] = append(conf[k], strings.ToLower(f[1]))
	}
}

func sshPorts(conf map[string][]string) []string {
	var out []string
	for _, p := range conf["port"] {
		if n, err := strconv.Atoi(p); err == nil && n > 0 && n < 65536 {
			out = append(out, p)
		}
	}
	// "ListenAddress host:port" adds ports too
	for _, a := range conf["listenaddress"] {
		if i := strings.LastIndex(a, ":"); i > 0 && !strings.HasSuffix(a, "]") {
			if n, err := strconv.Atoi(a[i+1:]); err == nil && n > 0 && n < 65536 {
				out = append(out, a[i+1:])
			}
		}
	}
	if len(out) == 0 {
		out = []string{"22"}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// SSHPorts returns the ports sshd listens on (22 when that cannot be found out).
func (s *System) SSHPorts() []string {
	if s.DryRun {
		return []string{"22"}
	}
	return sshPorts(sshdConfig())
}

// --------------------------------------------------------------------- hardening

// hardening is the kernel network configuration applied when Settings.Host.Harden is on.
// Only net.* keys: the service keeps CAP_NET_ADMIN and nothing broader. rp_filter is left
// alone because strict mode breaks the policy routing used for exit peers.
var hardening = [][2]string{
	{"net/ipv4/tcp_syncookies", "1"},
	{"net/ipv4/tcp_rfc1337", "1"},
	{"net/ipv4/icmp_echo_ignore_broadcasts", "1"},
	{"net/ipv4/icmp_ignore_bogus_error_responses", "1"},
	{"net/ipv4/conf/all/accept_redirects", "0"},
	{"net/ipv4/conf/default/accept_redirects", "0"},
	{"net/ipv4/conf/all/secure_redirects", "0"},
	{"net/ipv4/conf/default/secure_redirects", "0"},
	{"net/ipv4/conf/all/send_redirects", "0"},
	{"net/ipv4/conf/default/send_redirects", "0"},
	{"net/ipv4/conf/all/accept_source_route", "0"},
	{"net/ipv4/conf/default/accept_source_route", "0"},
	{"net/ipv6/conf/all/accept_redirects", "0"},
	{"net/ipv6/conf/default/accept_redirects", "0"},
	{"net/ipv6/conf/all/accept_source_route", "0"},
	{"net/ipv6/conf/default/accept_source_route", "0"},
}

func sysctlGet(key string) (string, bool) {
	b, err := os.ReadFile("/proc/sys/" + key)
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(b)), true
}

// harden writes the settings that differ; keys this kernel does not have are skipped.
func harden() []string {
	var errs []string
	for _, kv := range hardening {
		cur, ok := sysctlGet(kv[0])
		if !ok || cur == kv[1] {
			continue
		}
		if err := os.WriteFile("/proc/sys/"+kv[0], []byte(kv[1]), 0o644); err != nil {
			errs = append(errs, fmt.Sprintf("kernel hardening: %s: %v", strings.ReplaceAll(kv[0], "/", "."), err))
		}
	}
	return errs
}

// notHardened lists the settings that differ from the hardened values.
func notHardened() []string {
	var out []string
	for _, kv := range hardening {
		if cur, ok := sysctlGet(kv[0]); ok && cur != kv[1] {
			out = append(out, strings.ReplaceAll(kv[0], "/", "."))
		}
	}
	return out
}

// ------------------------------------------------------------------------- audit

// Check is one line of the host audit.
type Check struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"` // ok | warn | bad | unknown
	Detail string `json:"detail"`
	Fix    string `json:"fix,omitempty"`    // a command to run on the VPS
	Action string `json:"action,omitempty"` // a host setting the dashboard can turn on: firewall | ssh_guard | harden
}

// HostView is what the dashboard shows about the VPS itself.
type HostView struct {
	SSHPorts  []string `json:"ssh_ports"`
	Listening []string `json:"listening"` // "tcp/80": services reachable from the internet today
	// what the firewall lets in (or would, when it is off)
	OpenTCP []string `json:"open_tcp"`
	OpenUDP []string `json:"open_udp"`
	// AlwaysTCP and AlwaysUDP are open whatever the open-ports list says: SSH, WireGuard and
	// the dashboard where it is meant to be reachable.
	AlwaysTCP []string `json:"always_tcp"`
	AlwaysUDP []string `json:"always_udp"`
	// Closed are listening services the firewall cuts off (or would).
	Closed []string `json:"closed"`
	Checks []Check  `json:"checks"`
}

func exists(paths ...string) bool {
	for _, p := range paths {
		if m, _ := filepath.Glob(p); len(m) > 0 {
			return true
		}
	}
	return false
}

func inPorts(list []string, port string) bool {
	n, _ := strconv.Atoi(port)
	for _, it := range list {
		lo, hi, isRange := strings.Cut(it, "-")
		l, _ := strconv.Atoi(lo)
		h := l
		if isRange {
			h, _ = strconv.Atoi(hi)
		}
		if n >= l && n <= h {
			return true
		}
	}
	return false
}

// Host audits the VPS. It only reads.
func (s *System) Host(st *store.State) HostView {
	env := s.Env(st)
	h := st.Settings.Host
	ssh, tcp, udp := render.HostOpenPorts(st, env)
	v := HostView{SSHPorts: ssh, OpenTCP: append(slices.Clone(ssh), tcp...), OpenUDP: udp, Listening: []string{}, Closed: []string{}}
	bare := *st
	bare.Settings.Host.OpenPorts = nil
	_, atcp, audp := render.HostOpenPorts(&bare, env)
	v.AlwaysTCP, v.AlwaysUDP = append(slices.Clone(ssh), atcp...), append([]string{}, audp...)
	for _, p := range dedupeSorted(env.KeepTCP) {
		v.Listening = append(v.Listening, "tcp/"+p)
		if !inPorts(v.OpenTCP, p) {
			v.Closed = append(v.Closed, "tcp/"+p)
		}
	}
	for _, p := range dedupeSorted(env.KeepUDP) {
		v.Listening = append(v.Listening, "udp/"+p)
		if !inPorts(v.OpenUDP, p) {
			v.Closed = append(v.Closed, "udp/"+p)
		}
	}

	add := func(c Check) { v.Checks = append(v.Checks, c) }

	// firewall
	switch {
	case h.Firewall:
		add(Check{ID: "firewall", Title: "Host firewall", Status: "ok",
			Detail: "New connections to the VPS are dropped unless a port is open."})
	case len(v.Closed) > 0:
		add(Check{ID: "firewall", Title: "Host firewall", Status: "bad", Action: "firewall",
			Detail: "Off. Reachable from the internet besides SSH and WireGuard: " + strings.Join(v.Closed, ", ") + "."})
	default:
		add(Check{ID: "firewall", Title: "Host firewall", Status: "warn", Action: "firewall",
			Detail: "Off. Any service started on this VPS later is reachable from the internet at once."})
	}

	// ssh
	var conf map[string][]string
	if s.DryRun {
		conf = map[string][]string{"port": {"22"}, "passwordauthentication": {"yes"}, "permitrootlogin": {"yes"}}
	} else {
		conf = sshdConfig()
	}
	first := func(k, def string) string {
		if len(conf[k]) > 0 {
			return conf[k][0]
		}
		return def
	}
	const sshFix = "/etc/ssh/sshd_config.d/00-hardening.conf"
	if len(conf) == 0 {
		add(Check{ID: "ssh_password", Title: "SSH password sign-in", Status: "unknown",
			Detail: "The sshd configuration could not be read."})
	} else {
		if first("passwordauthentication", "yes") == "no" && first("kbdinteractiveauthentication", "no") == "no" {
			add(Check{ID: "ssh_password", Title: "SSH password sign-in", Status: "ok", Detail: "Off: only keys are accepted."})
		} else {
			add(Check{ID: "ssh_password", Title: "SSH password sign-in", Status: "bad",
				Detail: "On. Passwords are guessed around the clock on every public address. Add your key to " +
					"~/.ssh/authorized_keys and check that key sign-in works before turning passwords off.",
				Fix: "printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' | sudo tee " + sshFix +
					" && sudo sshd -t && (sudo systemctl reload ssh || sudo systemctl reload sshd)"})
		}
		switch first("permitrootlogin", "prohibit-password") {
		case "no":
			add(Check{ID: "ssh_root", Title: "SSH root sign-in", Status: "ok", Detail: "Off."})
		case "yes":
			add(Check{ID: "ssh_root", Title: "SSH root sign-in", Status: "warn",
				Detail: "Root may sign in with a password. Allow keys only, or sign in as another user and use sudo.",
				Fix:    "echo 'PermitRootLogin prohibit-password' | sudo tee -a " + sshFix + " && sudo sshd -t && (sudo systemctl reload ssh || sudo systemctl reload sshd)"})
		default:
			add(Check{ID: "ssh_root", Title: "SSH root sign-in", Status: "ok", Detail: "Keys only."})
		}
	}
	switch {
	case h.Firewall && h.SSHGuard:
		add(Check{ID: "ssh_guard", Title: "SSH brute-force protection", Status: "ok",
			Detail: "An address that opens more than " + strings.SplitN(render.SSHGuardRate, " ", 2)[0] + " new SSH connections is dropped."})
	case s.DryRun || !exists("/run/fail2ban/fail2ban.pid", "/run/fail2ban/fail2ban.sock", "/run/sshguard.pid", "/run/crowdsec*"):
		add(Check{ID: "ssh_guard", Title: "SSH brute-force protection", Status: "warn", Action: "ssh_guard",
			Detail: "Nothing slows down repeated SSH sign-in attempts."})
	default:
		add(Check{ID: "ssh_guard", Title: "SSH brute-force protection", Status: "ok", Detail: "fail2ban, sshguard or CrowdSec is running."})
	}

	// kernel
	if missing := notHardened(); s.DryRun && !h.Harden || len(missing) > 0 {
		c := Check{ID: "harden", Title: "Kernel network hardening", Status: "warn", Action: "harden",
			Detail: "ICMP redirects, source routing or missing SYN-flood protection leave room for spoofing and floods."}
		if h.Harden && len(missing) > 0 {
			c.Action, c.Detail = "", "Turned on, but these could not be set: "+strings.Join(missing, ", ")+"."
		}
		add(c)
	} else {
		add(Check{ID: "harden", Title: "Kernel network hardening", Status: "ok",
			Detail: "Redirects and source routing are ignored; SYN cookies are on."})
	}

	// updates
	switch {
	case s.DryRun:
		add(Check{ID: "updates", Title: "Automatic security updates", Status: "warn",
			Detail: "Not set up. Security fixes are installed only when you run the updates yourself.",
			Fix:    "sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades"})
	case exists("/etc/apt/apt.conf.d"):
		on := false
		files, _ := filepath.Glob("/etc/apt/apt.conf.d/*")
		for _, f := range files {
			b, _ := os.ReadFile(f)
			for _, line := range strings.Split(string(b), "\n") {
				l := strings.TrimSpace(line)
				if strings.HasPrefix(l, "APT::Periodic::Unattended-Upgrade") {
					on = strings.Contains(l, `"1"`) // later files override earlier ones
				}
			}
		}
		if on {
			add(Check{ID: "updates", Title: "Automatic security updates", Status: "ok", Detail: "unattended-upgrades is on."})
		} else {
			add(Check{ID: "updates", Title: "Automatic security updates", Status: "warn",
				Detail: "Not set up. Security fixes are installed only when you run the updates yourself.",
				Fix:    "sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades"})
		}
	case exists("/etc/dnf", "/etc/yum.conf"):
		if exists("/etc/systemd/system/timers.target.wants/dnf-automatic*.timer") {
			add(Check{ID: "updates", Title: "Automatic security updates", Status: "ok", Detail: "dnf-automatic is on."})
		} else {
			add(Check{ID: "updates", Title: "Automatic security updates", Status: "warn",
				Detail: "Not set up. Security fixes are installed only when you run the updates yourself.",
				Fix:    "sudo dnf install -y dnf-automatic && sudo systemctl enable --now dnf-automatic-install.timer"})
		}
	default:
		add(Check{ID: "updates", Title: "Automatic security updates", Status: "unknown",
			Detail: "Could not tell on this distribution."})
	}
	if exists("/run/reboot-required") {
		add(Check{ID: "reboot", Title: "Pending restart", Status: "warn",
			Detail: "Installed updates (often the kernel) take effect only after a restart.", Fix: "sudo reboot"})
	}

	// the service itself
	if !s.DryRun {
		sandboxed := false
		if b, err := os.ReadFile("/proc/self/status"); err == nil {
			sandboxed = strings.Contains(string(b), "NoNewPrivs:\t1")
		}
		if sandboxed {
			add(Check{ID: "sandbox", Title: "wgdash service sandbox", Status: "ok",
				Detail: "Runs under systemd with a read-only system and only network privileges."})
		} else {
			add(Check{ID: "sandbox", Title: "wgdash service sandbox", Status: "warn",
				Detail: "wgdash is not running under its hardened systemd unit.",
				Fix:    "curl -fsSL https://github.com/9zigen/wgdash/releases/latest/download/install.sh | sudo bash"})
		}
	}

	// dashboard sign-in
	a := st.Settings.Auth
	switch {
	case a.TOTPSecret != "" || len(a.Passkeys) > 0:
		add(Check{ID: "login", Title: "Dashboard sign-in", Status: "ok", Detail: "Protected by a second factor or a passkey."})
	case st.Settings.DashboardAccess == store.AccessPublic || env.DashPublicBind:
		add(Check{ID: "login", Title: "Dashboard sign-in", Status: "bad",
			Detail: "The dashboard is reachable from the internet with a password alone. Add two-factor codes or a passkey on the Security page."})
	default:
		add(Check{ID: "login", Title: "Dashboard sign-in", Status: "warn",
			Detail: "Password only. Add two-factor codes or a passkey on the Security page."})
	}
	return v
}

func dedupeSorted(in []string) []string {
	out := slices.Clone(in)
	slices.SortFunc(out, func(a, b string) int {
		x, _ := strconv.Atoi(a)
		y, _ := strconv.Atoi(b)
		return x - y
	})
	return slices.Compact(out)
}
