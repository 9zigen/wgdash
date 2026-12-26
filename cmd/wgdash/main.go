// Command wgdash is a WireGuard server manager with a web dashboard.
//
//	wgdash serve [-bind 127.0.0.1:8080]
//	wgdash set-password [-stdin]
//	wgdash set-endpoint HOST
//	wgdash apply          re-apply state to the host
//	wgdash down           remove all wgdash interfaces, routes, rules and the nft table
//	wgdash peer-conf NAME print a peer's client config
//	wgdash update [-check] install the latest release and restart the service
//	wgdash backup         print a backup of the configuration
//	wgdash restore FILE   restore a backup (the login is not changed)
//	wgdash firewall on|off|status  the host firewall (off is the way back in from the console)
//	wgdash reset-login    remove 2FA, passkeys and the access allowlist (keeps the password)
//	wgdash https [off|self|auto]  built-in HTTPS: self-signed or Let's Encrypt
//	wgdash access [local|vpn|public]  where the dashboard is served
//	wgdash tls-fingerprint print the self-signed certificate's fingerprint
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"golang.org/x/term"

	wgdash "github.com/9zigen/wgdash"
	"github.com/9zigen/wgdash/internal/api"
	"github.com/9zigen/wgdash/internal/connlog"
	"github.com/9zigen/wgdash/internal/render"
	"github.com/9zigen/wgdash/internal/store"
	"github.com/9zigen/wgdash/internal/system"
	"github.com/9zigen/wgdash/internal/update"
	"github.com/9zigen/wgdash/web"
)

var version = "dev"

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func usage() {
	fmt.Fprintf(os.Stderr, `wgdash %s – WireGuard server dashboard

usage:
  wgdash serve [-bind ADDR]   run the dashboard (and apply state on start)
  wgdash init                 create the state for a new install (done automatically on first use);
                              prints the first network's interface, UDP port and subnet
  wgdash set-password [-stdin]
  wgdash set-endpoint HOST    public hostname/IP clients connect to
  wgdash apply                re-apply state to the host
  wgdash down                 remove everything wgdash created on the host
  wgdash peer-conf NAME       print a peer's client config
  wgdash update [-check]      install the latest release and restart the service
  wgdash backup               print a backup of the configuration (set WGDASH_BACKUP_PASSPHRASE to encrypt)
  wgdash restore FILE         restore a backup (networks, peers, links, server settings; not the login)
  wgdash firewall on|off|status  host firewall; "off" is the way back in if it cut something off
  wgdash reset-login          locked out? removes 2FA, passkeys and the allowlist (keeps the password)
  wgdash https [status|off|self|auto]
                              built-in HTTPS: "self" is a self-signed certificate, "auto" a Let's
                              Encrypt one for the endpoint hostname (accepts the Let's Encrypt terms)
  wgdash access [status|local|vpn|public]
                              where the dashboard is served; "public" is port 443 and needs HTTPS
  wgdash tls-fingerprint      SHA-256 fingerprint of the self-signed certificate
  wgdash version

environment:
  WGDASH_TLS            HTTPS until it is chosen in the dashboard or with "wgdash https":
                        "auto" (Let's Encrypt) or "self" (self-signed)
  WGDASH_TRUSTED_PROXIES  reverse proxies whose X-Forwarded-For is believed, e.g. 127.0.0.1
  WGDASH_UPDATE_CHECK   set to 0 to stop the dashboard from checking GitHub for new releases
  WGDASH_STATE          state file (default /var/lib/wgdash/state.json)
  WGDASH_BIND           listen address (default 127.0.0.1:8080)
  WGDASH_RUN_DIR        runtime dir for wg configs (default /run/wgdash)
  WGDASH_SECURE_COOKIE  set to 1 when served over HTTPS
  WGDASH_DRY_RUN        set to 1 to never touch the host
`, version)
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	statePath := env("WGDASH_STATE", "/var/lib/wgdash/state.json")
	sys := system.New(env("WGDASH_RUN_DIR", "/run/wgdash"), os.Getenv("WGDASH_DRY_RUN") == "1")

	// initState creates the state on first use, with a first network that does not collide
	// with WireGuard tunnels, ports or subnets already on this host.
	initState := func() (created bool) {
		if _, err := os.Stat(statePath); err == nil {
			return false
		}
		d := sys.FreeDefaults()
		if err := store.Create(statePath, store.NewState(d.Iface, d.Port, d.CIDR)); err != nil {
			log.Fatal(err)
		}
		for _, n := range d.Notes {
			fmt.Fprintln(os.Stderr, "note:", n)
		}
		return true
	}
	open := func() *store.Store {
		initState()
		st, err := store.Open(statePath)
		if err != nil {
			log.Fatal(err)
		}
		return st
	}

	switch cmd, args := os.Args[1], os.Args[2:]; cmd {
	case "serve":
		fs := flag.NewFlagSet("serve", flag.ExitOnError)
		bind := fs.String("bind", env("WGDASH_BIND", "127.0.0.1:8080"), "listen address")
		_ = fs.Parse(args)
		serve(open(), sys, *bind, statePath)

	case "init":
		if !initState() {
			fmt.Fprintln(os.Stderr, "state already exists, nothing to do")
		}
		n := open().Snapshot().Networks[0]
		fmt.Printf("%s %d %s\n", n.Iface, n.Port, n.CIDR)

	case "set-password":
		fs := flag.NewFlagSet("set-password", flag.ExitOnError)
		stdin := fs.Bool("stdin", false, "read the password from stdin")
		_ = fs.Parse(args)
		pw := readPassword(*stdin)
		if err := open().SetPassword(pw); err != nil {
			log.Fatal(err)
		}
		fmt.Println("password set")

	case "set-endpoint":
		if len(args) != 1 {
			usage()
			os.Exit(2)
		}
		if err := open().UpdateSettings(store.SettingsInput{Endpoint: &args[0]}); err != nil {
			log.Fatal(err)
		}

	case "apply":
		errs := sys.Apply(open().Snapshot())
		for _, e := range errs {
			fmt.Fprintln(os.Stderr, "error:", e)
		}
		if len(errs) > 0 {
			os.Exit(1)
		}

	case "down":
		sys.Teardown()

	case "peer-conf":
		if len(args) != 1 {
			usage()
			os.Exit(2)
		}
		st := open().Snapshot()
		for i := range st.Peers {
			if st.Peers[i].Name == args[0] || st.Peers[i].ID == args[0] {
				fmt.Print(render.ClientConf(st, &st.Peers[i], sys.Env(st)))
				return
			}
		}
		log.Fatal("peer not found")

	case "backup":
		// to stdout, unencrypted: redirect it somewhere only root can read
		data, err := store.EncodeBackup(open().Export(), version, os.Getenv("WGDASH_BACKUP_PASSPHRASE"))
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(string(data))

	case "restore":
		if len(args) != 1 {
			usage()
			os.Exit(2)
		}
		data, err := os.ReadFile(args[0])
		if err != nil {
			log.Fatal(err)
		}
		st, err := store.DecodeBackup(data, os.Getenv("WGDASH_BACKUP_PASSPHRASE"))
		if err != nil {
			log.Fatal(err)
		}
		if err := open().Restore(st); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("restored %d network(s) and %d peer(s); the login was not changed\n", len(st.Networks), len(st.Peers))
		fmt.Println("apply it to the host with: systemctl reload wgdash   (or: wgdash apply)")

	case "firewall":
		// the way out from the VPS console when the host firewall cut something off
		if len(args) != 1 || (args[0] != "on" && args[0] != "off" && args[0] != "status") {
			log.Fatal("usage: wgdash firewall on|off|status")
		}
		st := open()
		if args[0] != "status" {
			if err := st.SetFirewall(args[0] == "on"); err != nil {
				log.Fatal(err)
			}
			// the running service knows where the dashboard listens, so let it apply the change
			if err := exec.Command("systemctl", "reload", "wgdash").Run(); err != nil {
				if errs := sys.Apply(st.Snapshot()); len(errs) > 0 {
					log.Fatal(strings.Join(errs, "\n"))
				}
			}
		}
		snap := st.Snapshot()
		if !snap.Settings.Host.Firewall {
			fmt.Println("host firewall: off")
			break
		}
		ssh, tcp, udp := render.HostOpenPorts(snap, sys.Env(snap))
		fmt.Printf("host firewall: on\n  ssh: %s\n  tcp: %s\n  udp: %s\n", strings.Join(ssh, " "), strings.Join(tcp, " "), strings.Join(udp, " "))

	case "reset-login":
		if err := open().ResetLogin(); err != nil {
			log.Fatal(err)
		}
		fmt.Println("two-factor codes, passkeys and the access allowlist were removed; password sign-in is on; everyone is signed out")

	case "https", "tls":
		if err := httpsCommand(args, open(), statePath); err != nil {
			log.Fatal(err)
		}

	case "access":
		if err := accessCommand(args, open(), statePath); err != nil {
			log.Fatal(err)
		}

	case "tls-fingerprint":
		fp, err := certFingerprint(filepath.Dir(statePath))
		if err != nil {
			log.Fatalf("no self-signed certificate yet (turn it on with: wgdash https self): %v", err)
		}
		fmt.Println(fp)

	case "update":
		fs := flag.NewFlagSet("update", flag.ExitOnError)
		check := fs.Bool("check", false, "only report whether a newer release exists")
		force := fs.Bool("force", false, "install the latest release even if this build is not older")
		_ = fs.Parse(args)
		selfUpdate(*check, *force)

	case "version", "-v", "--version":
		fmt.Println(version)

	default:
		usage()
		os.Exit(2)
	}
}

func readPassword(fromStdin bool) string {
	if fromStdin || !term.IsTerminal(int(os.Stdin.Fd())) {
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		return strings.TrimRight(line, "\r\n")
	}
	fmt.Fprint(os.Stderr, "New admin password: ")
	a, _ := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Fprint(os.Stderr, "\nRepeat: ")
	b, _ := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Fprintln(os.Stderr)
	if string(a) != string(b) {
		log.Fatal("passwords do not match")
	}
	return string(a)
}

// selfUpdate replaces this binary with the latest release and restarts the service.
func selfUpdate(checkOnly, force bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	client := &http.Client{Timeout: 5 * time.Minute}
	rel, err := update.Latest(ctx, client, update.DefaultAPI)
	if err != nil {
		log.Fatalf("cannot check for updates: %v", err)
	}
	tag, url := rel.Tag, rel.URL
	newer := update.Newer(version, tag)
	fmt.Printf("installed: %s\nlatest:    %s  (%s)\n", version, tag, url)
	if newer && rel.Notes != "" {
		fmt.Printf("\nWhat's new in %s:\n%s\n\n", tag, rel.Notes)
	}
	if checkOnly {
		if newer {
			fmt.Println("an update is available – run `wgdash update` as root")
			os.Exit(10)
		}
		fmt.Println("up to date")
		return
	}
	if !newer && !force {
		fmt.Println("nothing to do (use -force to reinstall the latest release)")
		return
	}
	if runtime.GOOS != "linux" {
		log.Fatalf("releases are built for linux only (this is %s)", runtime.GOOS)
	}
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("downloading %s …\n", tag)
	if err := update.Install(ctx, client, update.DefaultDownload, tag, exe); err != nil {
		log.Fatalf("update failed, nothing was changed: %v", err)
	}
	fmt.Printf("installed %s to %s\n", tag, exe)
	// restart only if the service is running; state and configuration are untouched
	if exec.Command("systemctl", "is-active", "--quiet", "wgdash").Run() == nil {
		if out, err := exec.Command("systemctl", "restart", "wgdash").CombinedOutput(); err != nil {
			log.Fatalf("installed, but restarting the service failed: %v\n%s", err, out)
		}
		fmt.Println("service restarted")
	} else {
		fmt.Println("the wgdash service is not running – start it with: systemctl start wgdash")
	}
}

func serve(st *store.Store, sys *system.System, bind, statePath string) {
	stateDir := filepath.Dir(statePath)
	srv := api.New(st, sys, web.Dist(), os.Getenv("WGDASH_SECURE_COOKIE") == "1")
	srv.Version, srv.Changelog = version, wgdash.Changelog
	srv.TLSEnv, sys.TLSEnv = os.Getenv("WGDASH_TLS"), os.Getenv("WGDASH_TLS")
	srv.SignInLogPath = filepath.Join(stateDir, "signins.json")
	srv.LoadSignIns()
	srv.ConnLog = connlog.Open(filepath.Join(stateDir, "connections.json"), st.Snapshot().ConnLogSize())
	proxies, err := parseTrustedProxies(os.Getenv("WGDASH_TRUSTED_PROXIES"))
	if err != nil {
		log.Fatal(err)
	}
	srv.TrustedProxies = proxies
	if os.Getenv("WGDASH_UPDATE_CHECK") != "0" {
		srv.Updates = update.NewChecker(version)
		srv.Updates.Changelog = wgdash.Changelog
		go srv.Updates.Run(context.Background())
	}
	if st.Snapshot().Settings.AdminHash == "" {
		log.Print("WARNING: no admin password set – run `wgdash set-password`")
	}
	if sys.DryRun {
		log.Print("dry-run mode: nothing will be applied to the host")
	}

	ls, err := newListeners(srv.Handler(), st, sys, bind, srv.TLSEnv, stateDir)
	if err != nil {
		log.Fatal(err)
	}
	srv.HTTPS, srv.BindAll, srv.SelfFingerprint = ls.info, isWildcardAddr(bind), ls.selfFingerprint
	srv.Port, sys.DashPort = portNumber(ls.port), portNumber(ls.port)
	sys.DashPublicBind = !isLoopbackAddr(bind)
	log.Printf("wgdash %s starting", version)
	srv.ApplyNow() // VPN addresses exist only after this
	// Only WGDASH_BIND must answer for the service to be worth running: with it there is a way in
	// (the SSH tunnel) to fix whatever keeps the other addresses from starting.
	if err := ls.reconcile(); err != nil {
		if !ls.serving(bind) {
			log.Fatal(err)
		}
		log.Printf("starting anyway: %v", err)
	}
	srv.AfterApply = ls.reconcile
	go srv.RunConnLog(context.Background())

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	for s := range sig {
		if s == syscall.SIGHUP { // reload: re-apply state
			log.Print("SIGHUP: re-applying state")
			srv.ApplyNow()
			continue
		}
		break
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ls.shutdown(ctx)
	srv.ConnLog.Flush()
	sys.StopRefusalLogging() // nobody reads them while wgdash is stopped
}
