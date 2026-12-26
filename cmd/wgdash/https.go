package main

// `wgdash https` and `wgdash access`: the console side of Security → Dashboard access. They save
// the choice in the state and ask the running service to follow it, like the dashboard does.

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/wgdash/wgdash/internal/store"
)

// envFile is where the service gets its environment (EnvironmentFile= in the unit).
var envFile = "/etc/default/wgdash"

// serviceEnv is a variable as the service sees it: from the service's own file, which a root
// shell does not load, and only when the file does not set it from this shell's environment.
func serviceEnv(key, def string) string {
	val, found := "", false
	if b, err := os.ReadFile(envFile); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if v, ok := strings.CutPrefix(strings.TrimSpace(line), key+"="); ok {
				val, found = strings.Trim(strings.TrimSpace(v), `"'`), true // the last one wins, as in systemd
			}
		}
	}
	if !found {
		val = os.Getenv(key)
	}
	if val == "" {
		return def
	}
	return val
}

// reloadService makes the running service pick up a change of state. It reports whether there
// is a running service to do so.
func reloadService() bool {
	if exec.Command("systemctl", "is-active", "--quiet", "wgdash").Run() != nil {
		return false
	}
	return exec.Command("systemctl", "reload", "wgdash").Run() == nil
}

const httpsUsage = `usage: wgdash https [status|off|self|auto]
  status   what is on, where the dashboard is served, and the certificate (the default)
  off      plain HTTP
  self     a self-signed certificate on every address except localhost
  auto     a Let's Encrypt certificate for the endpoint hostname, on port 443 with Internet access;
           the VPN addresses stay on plain HTTP`

func httpsCommand(args []string, st *store.Store, statePath string) error {
	env := serviceEnv("WGDASH_TLS", "")
	stateDir := filepath.Dir(statePath)
	if len(args) > 1 {
		return fmt.Errorf("%s", httpsUsage)
	}
	if len(args) == 0 || args[0] == "status" {
		printHTTPS(st.Snapshot(), env, stateDir)
		return nil
	}
	mode := args[0]
	if mode == "on" {
		mode = store.TLSSelf // works everywhere; Let's Encrypt has requirements, so it is asked for by name
	}
	before := tlsReport(stateDir, st.Snapshot(), env)
	if err := st.SetTLS(mode, env); err != nil {
		return err
	}
	// sessions from before HTTPS travelled unencrypted, and their cookies still would
	if before.Mode == "" && st.Snapshot().TLSMode(env) != "" {
		if err := st.RotateSecret(); err != nil {
			return err
		}
		fmt.Println("Everyone is signed out of the dashboard: sign in again over HTTPS.")
	}
	if mode == store.TLSAuto {
		fmt.Println("Using Let's Encrypt means accepting its Subscriber Agreement: https://letsencrypt.org/repository/")
	}
	if reloadService() {
		// the service writes the self-signed certificate when it starts serving it
		for i := 0; i < 20 && mode == store.TLSSelf && tlsReport(stateDir, st.Snapshot(), env).Cert == nil; i++ {
			time.Sleep(100 * time.Millisecond)
		}
	} else {
		fmt.Println("The wgdash service is not running; the change applies when it starts.")
	}
	printHTTPS(st.Snapshot(), env, stateDir)
	if after := tlsReport(stateDir, st.Snapshot(), env); mode == store.TLSSelf && after.Cert != nil &&
		(before.Cert == nil || before.Cert.Fingerprint != after.Cert.Fingerprint || before.Mode != store.TLSSelf) {
		fmt.Println("\nYour browser will warn about this certificate once. Before you accept it, compare the")
		fmt.Println("SHA-256 fingerprint it shows with the one above.")
	}
	return nil
}

func printHTTPS(st *store.State, env, stateDir string) {
	info := tlsReport(stateDir, st, env)
	label := map[string]string{"": "off", store.TLSSelf: "self-signed certificate", store.TLSAuto: "Let's Encrypt"}[info.Mode]
	if st.Settings.TLS == "" && env != "" {
		label += " (from WGDASH_TLS in " + envFile + ")"
	}
	fmt.Println("https:  " + label)
	fmt.Println("access: " + st.Settings.DashboardAccess)
	for _, u := range dashboardURLs(st, env) {
		fmt.Println("  " + u)
	}
	switch c := info.Cert; {
	case c != nil:
		left := time.Until(time.Unix(c.NotAfter, 0))
		fmt.Printf("certificate: %s\n  issued by:   %s\n  valid until: %s (%d days)\n  fingerprint: %s\n",
			strings.Join(c.Names, ", "), c.Issuer, time.Unix(c.NotAfter, 0).Format("2006-01-02"), int(left.Hours()/24), c.Fingerprint)
	case info.Mode == store.TLSSelf:
		fmt.Println("certificate: none yet; the service creates it when it starts")
	case info.Mode == store.TLSAuto && st.Settings.DashboardAccess != store.AccessPublic:
		fmt.Println("certificate: none yet; Let's Encrypt is used once access is Internet (wgdash access public)")
	case info.Mode == store.TLSAuto:
		fmt.Printf("certificate: none yet; it is requested when the service starts serving port 443.\n"+
			"  %s must point to this server and port 443 must be reachable from the internet.\n"+
			"  If it does not arrive: journalctl -u wgdash | grep -i encrypt\n", st.Settings.Endpoint)
	}
}

// dashboardURLs lists where the dashboard is served, as the service's listeners decide it.
func dashboardURLs(st *store.State, env string) []string {
	l := &listeners{bind: serviceEnv("WGDASH_BIND", "127.0.0.1:8080"), tlsEnv: env}
	_, l.port, _ = net.SplitHostPort(l.bind)
	var out []string
	for addr, cert := range l.desired(st) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			continue
		}
		note := ""
		switch {
		case host == "" || host == "0.0.0.0" || host == "::":
			host, note = st.Settings.Endpoint, "  (every address of this server)"
			if host == "" {
				host = "SERVER-ADDRESS"
			}
		case isLoopbackAddr(addr):
			note = "  (this machine only: SSH tunnel or a local proxy)"
		case addr != l.bind:
			note = "  (VPN peers only)"
		}
		scheme := "http"
		if cert != tlsOff {
			scheme = "https"
			if port == "443" {
				port = ""
			}
		}
		if port != "" {
			host = net.JoinHostPort(host, port)
		} else if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		out = append(out, scheme+"://"+host+note)
	}
	sort.Strings(out)
	return out
}

const accessUsage = `usage: wgdash access [status|local|vpn|public]
  status   where the dashboard is served (the default)
  local    only on WGDASH_BIND (localhost by default: SSH tunnel or a local proxy)
  vpn      also on the VPN server addresses, for connected peers
  public   also on port 443 of every address of this server; needs HTTPS`

func accessCommand(args []string, st *store.Store, statePath string) error {
	env := serviceEnv("WGDASH_TLS", "")
	if len(args) > 1 {
		return fmt.Errorf("%s", accessUsage)
	}
	if len(args) == 0 || args[0] == "status" {
		printHTTPS(st.Snapshot(), env, filepath.Dir(statePath))
		return nil
	}
	access := args[0]
	if access == "internet" {
		access = store.AccessPublic
	}
	if err := st.SetDashboardAccess(access, env); err != nil {
		return err
	}
	if !reloadService() {
		fmt.Println("The wgdash service is not running; the change applies when it starts.")
	}
	printHTTPS(st.Snapshot(), env, filepath.Dir(statePath))
	if a := st.Snapshot().Settings.Auth; access == store.AccessPublic && a.TOTPSecret == "" && len(a.Passkeys) == 0 {
		fmt.Println("\nWARNING: the dashboard is now reachable from the internet with a password alone.")
		fmt.Println("Add two-factor codes or a passkey under Security.")
	}
	return nil
}
