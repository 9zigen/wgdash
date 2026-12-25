package render

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/9zigen/wgdash/internal/store"
)

// machine is a pretend Linux box: the script runs for real, with stand-ins for the system commands
// and with /etc/wireguard in a temporary folder.
type machine struct {
	t   *testing.T
	dir string
}

func newMachine(t *testing.T, systemd bool) *machine {
	m := &machine{t, t.TempDir()}
	for _, d := range []string{"bin", "etc", "up", "run"} {
		if err := os.Mkdir(filepath.Join(m.dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	bin := map[string]string{
		"id":         "echo 0",
		"iptables":   "exit 0",
		"resolvconf": "exit 0",
		"sysctl":     "exit 0",
		"nft":        "exit 0",
		"journalctl": "echo from the journal",
		"ip":         `[ -e "$M/up/$4" ]`,
		"sleep":      "exit 0",
		// a config with DEAF in it starts, but the VPS never answers
		"wg": `[ "$1" = show ] || exit 0
if [ "$3" = peers ]; then echo key; exit; fi
grep -q DEAF "$M/etc/$2.conf" && { printf 'key\t0\n'; exit; }
printf 'key\t%s\n' "$(date +%s)"`,
		// a config with BROKEN in it does not start
		"wg-quick": `echo "wg-quick $*" >> "$M/log"
if [ "$1" = down ]; then rm "$M/up/$2"; exit; fi
grep -q BROKEN "$M/etc/$2.conf" && { echo "bad config" >&2; exit 1; }
touch "$M/up/$2"`,
		"systemctl": `echo "systemctl $*" >> "$M/log"
i="${2#wg-quick@}"
case "$1" in
stop) rm -f "$M/up/$i" ;;
restart) grep -q BROKEN "$M/etc/$i.conf" && exit 1; touch "$M/up/$i" ;;
esac`,
	}
	for name, body := range bin {
		m.command(name, body)
	}
	if systemd {
		if err := os.Mkdir(filepath.Join(m.dir, "systemd"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return m
}

// command replaces one of the pretend system commands.
func (m *machine) command(name, body string) {
	m.t.Helper()
	if err := os.WriteFile(filepath.Join(m.dir, "bin", name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		m.t.Fatal(err)
	}
}

func (m *machine) shell(script string) *exec.Cmd {
	script = strings.NewReplacer("/etc/wireguard", m.dir+"/etc", "/run/wgdash", m.dir+"/run/wgdash", "/run/systemd/system", m.dir+"/systemd").Replace(script)
	cmd := exec.Command("sh")
	cmd.Stdin = strings.NewReader(script)
	cmd.Env = []string{"PATH=" + m.dir + "/bin:/usr/bin:/bin", "M=" + m.dir}
	return cmd
}

func (m *machine) run(script string) (string, bool) {
	m.t.Helper()
	out, err := m.shell(script).CombinedOutput()
	return string(out), err == nil
}

func (m *machine) start(script string) *exec.Cmd {
	m.t.Helper()
	cmd := m.shell(script)
	if err := cmd.Start(); err != nil {
		m.t.Fatal(err)
	}
	return cmd
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for range 500 {
		if ok() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out: %s", what)
}

func (m *machine) path(name string) string { return filepath.Join(m.dir, "etc", name) }

func (m *machine) read(name string) string {
	b, _ := os.ReadFile(m.path(name))
	return string(b)
}

func (m *machine) write(name, text string) {
	m.t.Helper()
	if err := os.WriteFile(m.path(name), []byte(text), 0o600); err != nil {
		m.t.Fatal(err)
	}
}

func linuxPeer(t *testing.T, in store.PeerInput) (*store.State, *store.Peer) {
	t.Helper()
	s := newStore(t)
	if err := s.UpdateSettings(store.SettingsInput{Endpoint: ptr("vpn.example.com")}); err != nil {
		t.Fatal(err)
	}
	in.NetworkID = ptr(net0(s).ID)
	p := mustPeer(t, s, in)
	return s.Snapshot(), p
}

func linuxScripts(t *testing.T, st *store.State, p *store.Peer, o LinuxOpts) (string, string) {
	t.Helper()
	setup, removal, err := LinuxScripts(st, p, env0, o)
	if err != nil {
		t.Fatal(err)
	}
	return setup, removal
}

func TestLinuxScriptSetsUpAndRemoves(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve"), RoutedSubnets: &[]string{"192.168.21.0/24"}})
	setup, removal := linuxScripts(t, st, p, LinuxOpts{})
	for _, systemd := range []bool{true, false} {
		m := newMachine(t, systemd)
		// twice: it has to be safe to run again
		for range 2 {
			if out, ok := m.run(setup); !ok || !strings.Contains(out, "Connected: wg-vps is up.") {
				t.Fatalf("systemd %v: %s", systemd, out)
			}
		}
		conf := m.read("wg-vps.conf")
		contains(t, conf, "PrivateKey = "+p.PrivateKey, "MASQUERADE", "PostUp = iptables -I FORWARD -i %i")
		if strings.Contains(conf, "DNS =") {
			t.Error("DNS is off, but the config sets it")
		}
		if fi, err := os.Stat(m.path("wg-vps.conf")); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("others can read the private key: %v %v", fi.Mode(), err)
		}
		if out, ok := m.run(removal); !ok {
			t.Fatal(out)
		}
		if left, _ := os.ReadDir(filepath.Join(m.dir, "etc")); len(left) != 0 {
			t.Errorf("left behind: %v", left)
		}
	}
}

func TestLinuxScriptLeavesOtherConfigsAlone(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, removal := linuxScripts(t, st, p, LinuxOpts{Iface: "wg0"})
	for name, tc := range map[string]struct{ file, conf, want string }{
		"someone else's": {"wg0.conf", "[Interface]\n", "does not have this peer's key"},
		"another peer":   {"wg0.conf", "# wgdash id: peer-other\n", "belongs to another wgdash peer"},
		// even after the peer got another address
		"same peer, other name": {"home.conf", strings.Replace(ClientConf(st, p, env0), p.Address, "10.8.0.77", 1), "already set up in"},
	} {
		m := newMachine(t, true)
		m.write(tc.file, tc.conf)
		if out, ok := m.run(setup); ok || !strings.Contains(out, tc.want) {
			t.Errorf("%s: %s", name, out)
		}
		if m.read(tc.file) != tc.conf {
			t.Errorf("%s: the config was changed", name)
		}
		if _, ok := m.run(removal); ok || m.read(tc.file) != tc.conf {
			t.Errorf("%s: the removal script touched it", name)
		}
	}
	// another VPN may use the same address
	m := newMachine(t, true)
	m.write("work.conf", "[Interface]\nPrivateKey = other\nAddress = "+p.Address+"/32\n")
	if out, ok := m.run(setup); !ok {
		t.Error(out)
	}
	// nor does a name that starts the same make it this peer's
	m = newMachine(t, true)
	office := "# wgdash peer: pve office  network: default (wg0)\n[Interface]\nPrivateKey = other\n"
	m.write("wg0.conf", office)
	if out, ok := m.run(setup); ok || m.read("wg0.conf") != office {
		t.Error(out)
	}
	// an interface without a config, from another tool
	m = newMachine(t, true)
	if err := os.WriteFile(filepath.Join(m.dir, "up", "wg0"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if out, ok := m.run(setup); ok || !strings.Contains(out, "already an interface called wg0") {
		t.Error(out)
	}
}

func TestLinuxScriptReplacesDownloadedConfig(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, removal := linuxScripts(t, st, p, LinuxOpts{Iface: "wg0"})
	m := newMachine(t, true)
	edited := ClientConf(st, p, env0) + "# my own rule\n"
	m.write("wg0.conf", edited)
	if err := os.Chmod(m.path("wg0.conf"), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, ok := m.run(setup); !ok || !strings.Contains(out, "kept in") {
		t.Fatal(out)
	}
	if m.read("wg0.conf.before-wgdash") != edited {
		t.Error("the edited config is lost")
	}
	for _, name := range []string{"wg0.conf", "wg0.conf.before-wgdash"} {
		if fi, err := os.Stat(m.path(name)); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("others can read the private key in %s: %v", name, err)
		}
	}
	if out, ok := m.run(removal); !ok || !strings.Contains(out, "still in") {
		t.Errorf("the removal script does not mention the old config: %s", out)
	}
}

func TestLinuxScriptGoesBackWhenTheNewConfigFails(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	for _, systemd := range []bool{true, false} {
		m := newMachine(t, systemd)
		broken := strings.Replace(setup, "MTU = ", "MTU = BROKEN", 1)
		if out, ok := m.run(broken); ok || !strings.Contains(out, "removed again") || m.read("wg-vps.conf") != "" {
			t.Errorf("systemd %v, first try: %s", systemd, out)
		}
		if out, ok := m.run(setup); !ok {
			t.Fatal(out)
		}
		before := m.read("wg-vps.conf")
		out, ok := m.run(broken)
		if ok || !strings.Contains(out, "the old one is running again") {
			t.Errorf("systemd %v: %s", systemd, out)
		}
		if _, err := os.Stat(filepath.Join(m.dir, "up", "wg-vps")); err != nil || m.read("wg-vps.conf") != before {
			t.Errorf("systemd %v: the old tunnel is not back", systemd)
		}
	}
}

func TestLinuxScriptGoesBackWhenTheVPSStopsAnswering(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	deaf := strings.Replace(setup, "MTU = ", "MTU = DEAF", 1)
	m := newMachine(t, true)
	// the first setup stays: there is nothing better to go back to
	if out, ok := m.run(deaf); ok || !strings.Contains(out, "has not answered yet") || !strings.Contains(m.read("wg-vps.conf"), "DEAF") {
		t.Fatal(out)
	}
	if out, ok := m.run(setup); !ok {
		t.Fatal(out)
	}
	before := m.read("wg-vps.conf")
	if out, ok := m.run(deaf); ok || !strings.Contains(out, "the old one is running again") || m.read("wg-vps.conf") != before {
		t.Error(out)
	}
	if left, _ := os.ReadDir(filepath.Join(m.dir, "etc")); len(left) != 1 {
		t.Errorf("left behind: %v", left)
	}
}

// Ctrl-C or a closed SSH session must not leave the machine with a config that can't connect.
func TestLinuxScriptFinishesWithoutItsTerminal(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	for _, sig := range []os.Signal{os.Interrupt, syscall.SIGHUP, os.Kill} {
		m := newMachine(t, true)
		if out, ok := m.run(setup); !ok {
			t.Fatal(out)
		}
		before := m.read("wg-vps.conf")
		m.command("sleep", "exec /bin/sleep 0.05")
		cmd := m.start(strings.Replace(setup, "MTU = ", "MTU = DEAF", 1))
		eventually(t, "the new config is in place", func() bool { return strings.Contains(m.read("wg-vps.conf"), "DEAF") })
		// everything in the foreground dies, as with a terminal
		out, _ := exec.Command("pgrep", "-P", strconv.Itoa(cmd.Process.Pid)).Output()
		for _, pid := range append(strings.Fields(string(out)), strconv.Itoa(cmd.Process.Pid)) {
			n, _ := strconv.Atoi(pid)
			if proc, err := os.FindProcess(n); err == nil && (sig != os.Kill || n == cmd.Process.Pid) {
				_ = proc.Signal(sig)
			}
		}
		eventually(t, "the old config is back", func() bool {
			_, old := os.Stat(m.path("wg-vps.conf.old"))
			_, pid := os.Stat(filepath.Join(m.dir, "run", "wgdash-wg-vps.pid"))
			return m.read("wg-vps.conf") == before && os.IsNotExist(old) && os.IsNotExist(pid)
		})
		_ = cmd.Wait()
	}
}

func TestLinuxScriptAfterAPowerFailure(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	deaf := strings.Replace(setup, "MTU = ", "MTU = DEAF", 1)
	m := newMachine(t, true)
	if out, ok := m.run(setup); !ok {
		t.Fatal(out)
	}
	// cut off while waiting: the config that can't connect is in place, the good one is in .old
	good := m.read("wg-vps.conf")
	m.write("wg-vps.conf.old", good)
	m.write("wg-vps.conf", strings.Replace(good, "MTU = ", "MTU = DEAF", 1))
	if out, ok := m.run(deaf); ok || m.read("wg-vps.conf") != good {
		t.Errorf("the good config is lost: %s", out)
	}
}

// A config made by hand can list other peers before the VPS, and they may be offline.
func TestLinuxScriptGoesBackToAConfigWithSeveralPeers(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	m := newMachine(t, true)
	m.command("wg", `[ "$1" = show ] || exit 0
if [ "$3" = peers ]; then printf 'other\nvps\n'; exit; fi
printf 'other\t0\n'
grep -q DEAF "$M/etc/$2.conf" || printf 'vps\t%s\n' "$(date +%s)"`)
	mine := ClientConf(st, p, env0) + "# by hand\n"
	m.write("wg-vps.conf", mine)
	if err := os.WriteFile(filepath.Join(m.dir, "up", "wg-vps"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if out, ok := m.run(strings.Replace(setup, "MTU = ", "MTU = DEAF", 1)); ok || m.read("wg-vps.conf") != mine {
		t.Error(out)
	}
}

func TestLinuxScriptsKeepAConfigMadeByHand(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, removal := linuxScripts(t, st, p, LinuxOpts{})
	const mine = "# by hand\n"
	// a run that replaced it was cut off, so it is only in .old
	m := newMachine(t, true)
	if out, ok := m.run(setup); !ok {
		t.Fatal(out)
	}
	m.write("wg-vps.conf.old", mine)
	if out, ok := m.run(removal); !ok || m.read("wg-vps.conf.before-wgdash") != mine {
		t.Errorf("removal: %s", out)
	}
	m = newMachine(t, true)
	if out, ok := m.run(setup); !ok {
		t.Fatal(out)
	}
	m.write("wg-vps.conf.old", mine)
	m.command("systemctl", "exit 1")
	m.command("wg-quick", "exit 1")
	if out, ok := m.run(setup); ok || m.read("wg-vps.conf.old") != mine {
		t.Errorf("a tunnel that does not stop: %s", out)
	}
}

func TestLinuxScriptChangesNothingWhenTheDiskIsFull(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("pve")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	m := newMachine(t, true)
	if out, ok := m.run(setup); !ok {
		t.Fatal(out)
	}
	before := m.read("wg-vps.conf")
	m.command("cat", `[ $# = 0 ] && { echo "no space left" >&2; exit 1; }
exec /bin/cat "$@"`)
	if out, ok := m.run(setup); ok || !strings.Contains(out, "nothing was changed") {
		t.Error(out)
	}
	if _, err := os.Stat(filepath.Join(m.dir, "up", "wg-vps")); err != nil || m.read("wg-vps.conf") != before {
		t.Error("the tunnel was touched")
	}
}

func TestLinuxScriptWithOwnKey(t *testing.T) {
	_, pub := store.GenKey()
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("byo"), PublicKey: ptr(pub)})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{})
	m := newMachine(t, true)
	if out, ok := m.run(setup); ok || !strings.Contains(out, "does not know this device's private key") {
		t.Fatal(out)
	}
	m.write("wg-vps.key", "secret\n")
	if out, ok := m.run(setup); !ok {
		t.Fatal(out)
	}
	conf := m.read("wg-vps.conf")
	if strings.Contains(conf, "PrivateKey") || !strings.Contains(conf, "PostUp = wg set %i private-key ") {
		t.Error(conf)
	}
}

func TestLinuxScriptOptions(t *testing.T) {
	st, p := linuxPeer(t, store.PeerInput{Name: ptr("Bob's box!")})
	setup, _ := linuxScripts(t, st, p, LinuxOpts{DNS: true})
	contains(t, setup, "\nDNS = 1.1.1.1\n")
	// an interactive bash reads this before the script runs
	if strings.Contains(setup, "box!") {
		t.Error("the peer's name can upset an interactive shell")
	}
	if out, ok := newMachine(t, true).run(setup); !ok {
		t.Error(out)
	}
	m := newMachine(t, false)
	if err := os.Remove(filepath.Join(m.dir, "bin", "resolvconf")); err != nil {
		t.Fatal(err)
	}
	if _, err := exec.LookPath("resolvconf"); err != nil {
		if out, ok := m.run(setup); ok || !strings.Contains(out, "needs resolvconf") || m.read("wg-vps.conf") != "" {
			t.Errorf("no resolvconf: %s", out)
		}
	}
	for _, bad := range []string{"a b", "sixteen-letters-", "../x", "-x", "x;reboot"} {
		if _, _, err := LinuxScripts(st, p, env0, LinuxOpts{Iface: bad}); err == nil {
			t.Errorf("interface name %q accepted", bad)
		}
	}
	st.Settings.Endpoint = ""
	if _, _, err := LinuxScripts(st, p, env0, LinuxOpts{}); err == nil {
		t.Error("a script without an endpoint cannot connect")
	}
}
