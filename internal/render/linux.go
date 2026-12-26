package render

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/wgdash/wgdash/internal/store"
)

// Linux setup: a shell script that installs WireGuard, writes this peer's config for wg-quick and
// starts the tunnel, now and at boot. It can be run again after a change. It only replaces configs of
// the same peer. The old one comes back if the new one won't start, or if the machine was connected
// before and isn't any more: it may be out of reach without the tunnel.
//
// People paste it into a root shell or run it as a file, often over SSH through the very tunnel it
// restarts. So:
//   - all of it runs in sh, whatever the login shell and its aliases are, and sh reads it to the end
//     (main) before it starts;
//   - everything that can fail is done before the tunnel stops;
//   - the switch itself runs in the background and writes to a log, which the script shows. Ctrl-C or a
//     closed terminal can't stop it halfway.

type LinuxOpts struct {
	Iface string `json:"iface"` // interface name, and the name of the config file
	DNS   bool   `json:"dns"`   // use the VPN's DNS server for the whole machine
}

// wg-quick takes the interface name from the file name, and Linux allows 15 characters
var linuxIfaceRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$`)

func (o *LinuxOpts) normalize() error {
	if o.Iface = strings.TrimSpace(o.Iface); o.Iface == "" {
		o.Iface = "wg-vps"
	}
	if !linuxIfaceRE.MatchString(o.Iface) {
		return &store.ValidationError{Msg: "interface name: up to 15 letters, digits, _ . or -"}
	}
	return nil
}

func shQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// linuxID marks a config as this peer's, whatever the peer is called by now.
func linuxID(p *store.Peer) string { return "# wgdash id: " + p.ID }

const linuxCommon = `set -u
umask 077
IFACE=@IFACE@
ENDPOINT=@ENDPOINT@
CONF="/etc/wireguard/$IFACE.conf"
RUN="/run/wgdash-$IFACE"

fail() { echo "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
systemd() { have systemctl && [ -d /run/systemd/system ]; }
is_up() { ip link show dev "$IFACE" >/dev/null 2>&1; }

# What counts is that the interface is gone: a PostDown command may fail after that.
turn_off() {
  if systemd; then systemctl stop "wg-quick@$IFACE"; fi
  if is_up; then wg-quick down "$IFACE"; fi
  if is_up; then return 1; fi
}

# The old config has done its job. One that this script did not write is kept for its owner.
put_away_old() {
  [ -e "$CONF.old" ] || return 0
  if grep -q '^# wgdash id: ' "$CONF.old"; then
    rm -f "$CONF.old"
    return 0
  fi
  KEPT="$CONF.before-wgdash"
  if [ -e "$KEPT" ]; then KEPT="$KEPT-$(date +%Y%m%d%H%M%S)"; fi
  mv -f "$CONF.old" "$KEPT"
  echo "Your previous config is kept in $KEPT"
}

check_start() {
  [ "$(id -u)" = 0 ] || fail "Run this as root."
  if [ -s "$RUN.pid" ] && kill -0 "$(cat "$RUN.pid")" 2>/dev/null; then
    fail "An earlier run is still finishing. Wait a minute, then run this again. Its log is $RUN.log"
  fi
}
`

const linuxSetup = `sh <<'WGDASH_SCRIPT'
# wgdash: sets up the WireGuard tunnel @NAME@ on Linux.
# Run it as root. It is safe to run again.
` + linuxCommon + `
# Only a config of this peer may be replaced, and its key may not run under a second name.
check_config() {
  @KEY@
  if [ -e "$CONF" ]; then
    if grep -q '^# wgdash id: ' "$CONF"; then
      grep -qxF @ID@ "$CONF" || fail "$CONF belongs to another wgdash peer. Choose another interface name."
    else
      printf '%s\n' "$KEY" | grep -qF -f - "$CONF" ||
        fail "$CONF is already there and does not have this peer's key. Choose another interface name. If it is an old config of this peer, stop that tunnel and move the file away first."
    fi
  elif is_up; then
    fail "There is already an interface called $IFACE. Choose another interface name."
  fi
  OTHER="$(printf '%s\n' @ID@ "$KEY" | grep -rlF -f - /etc/wireguard 2>/dev/null | grep '\.conf$' | grep -vxF "$CONF" | head -n 1)"
  [ -z "$OTHER" ] ||
    fail "This peer is already set up in $OTHER. Two tunnels with the same key disconnect each other: use that name as the interface name, or stop that tunnel and delete the file."
}

install_packages() {
  PM=""
  for x in apt-get dnf yum pacman zypper apk; do
    if have "$x"; then PM="$x"; break; fi
  done
  IPROUTE=iproute2
  PROCPS=procps
  case "$PM" in
    dnf | yum) IPROUTE=iproute PROCPS=procps-ng ;;
    pacman) PROCPS=procps-ng ;;
  esac
  PACKAGES=""
  have wg-quick || PACKAGES="wireguard-tools"
  have ip || PACKAGES="$PACKAGES $IPROUTE"
@PACKAGES@  [ -n "$PACKAGES" ] || return 0
  PACKAGES="${PACKAGES# }"
  echo "Installing $PACKAGES"
  case "$PM" in
    apt-get)
      apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $PACKAGES
      ;;
    dnf | yum) "$PM" install -y -q $PACKAGES ;;
    pacman) pacman -S --noconfirm --needed $PACKAGES ;;
    zypper) zypper --non-interactive install $PACKAGES ;;
    apk) apk add -q $PACKAGES ;;
    *) fail "Install $PACKAGES with your package manager, then run this again." ;;
  esac || fail "Could not install $PACKAGES. The reason is above."
}

# The whole file is written next to the old one first, so a full disk can't leave half a config.
write_config() {
  mkdir -p /etc/wireguard && rm -f "$CONF.new" && cat > "$CONF.new" <<'WGDASH_CONF' || return 1
@CONF@WGDASH_CONF
  if [ ! -e /proc/net/if_inet6 ] || [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null)" = 1 ]; then
    echo "IPv6 is turned off on this machine, so the tunnel is set up for IPv4 only."
    sed -e '/^AllowedIPs = /s/, [^,]*:[^,]*//g' -e '/^AllowedIPs = /s/= [^,]*:[^,]*, /= /' \
      -e '/^Address = /s/, .*:.*//' "$CONF.new" > "$CONF.tmp" && mv -f "$CONF.tmp" "$CONF.new" || return 1
  fi
}

# A keepalive makes WireGuard greet its peers, even when no route leads there. A config made by hand
# may have more of them than the VPS: any answer means that it works.
keepalive() {
  for x in $(wg show "$IFACE" peers); do
    wg set "$IFACE" peer "$x" persistent-keepalive "$1"
  done
}
connected() {
  is_up || return 1
  keepalive 5
  n=0
  while :; do
    LAST="$(wg show "$IFACE" latest-handshakes | cut -f 2 | sort -n | tail -n 1)"
    if [ "${LAST:-0}" -gt "$(($(date +%s) - 180))" ]; then
      keepalive @KEEPALIVE@
      return 0
    fi
    n=$((n + 1))
    [ "$n" -lt "$1" ] || break
    sleep 1
  done
  keepalive @KEEPALIVE@
  return 1
}

turn_on() {
  if systemd; then
    systemctl enable "wg-quick@$IFACE" && systemctl restart "wg-quick@$IFACE" && return 0
    journalctl -u "wg-quick@$IFACE" -n 12 --no-pager -o cat
    return 1
  fi
  wg-quick up "$IFACE"
}

go_back() {
  turn_off
  mv -f "$CONF.old" "$CONF"
  turn_on || fail "The old config does not start either. It is in $CONF."
}

switch_over() {
  WORKED=""
  SAVED=""
  if [ -e "$CONF.old" ]; then
    # an earlier run was cut off, by a power failure for example: .old is the last good config
    WORKED=yes
  elif [ -e "$CONF" ]; then
    # WireGuard tries again every 5 seconds, so this leaves room for one lost packet
    if connected 8; then WORKED=yes; fi
    cp -p "$CONF" "$CONF.old" && chmod 600 "$CONF.old" || {
      rm -f "$CONF.old" "$CONF.new"
      fail "Could not save the old config, so nothing was changed."
    }
    SAVED=yes
  fi
  turn_off || {
    if [ -n "$SAVED" ]; then rm -f "$CONF.old"; fi
    rm -f "$CONF.new"
    fail "Could not stop $IFACE, so the config was not changed. The reason is above."
  }
  if mv -f "$CONF.new" "$CONF" && turn_on; then :; else
    if [ -e "$CONF.old" ]; then
      go_back
      fail "The new config did not start, so the old one is running again. The reason is above."
    fi
    if systemd; then
      systemctl disable "wg-quick@$IFACE"
      systemctl reset-failed "wg-quick@$IFACE"
    fi
    rm -f "$CONF"
    fail "The tunnel did not start, so its config was removed again. The reason is above."
  fi
  echo "Waiting for the VPS to answer..."
  if connected 15; then
    put_away_old
    systemd || echo "This system has no systemd, so the tunnel will not start by itself at boot."
    echo "Connected: $IFACE is up."
    return 0
  fi
  if [ -n "$WORKED" ]; then
    go_back
    fail "The VPS did not answer with the new config, so the old one is running again. If the VPS was just restarting, run this again."
  fi
  put_away_old
  fail "$IFACE is up, but the VPS has not answered yet. Check that this machine may send UDP to $ENDPOINT and that the peer is turned on in wgdash."
}

show_log() {
  LINES_NOW="$(wc -l < "$RUN.log")"
  if [ "$LINES_NOW" -gt "$SHOWN" ]; then sed -n "$((SHOWN + 1)),$((LINES_NOW))p" "$RUN.log"; fi
  SHOWN="$LINES_NOW"
}

main() {
  check_start
  check_config
  install_packages
  write_config || {
    rm -f "$CONF.new" "$CONF.tmp"
    fail "Could not write the new config, so nothing was changed. The reason is above."
  }
  : > "$RUN.log" || fail "Could not write $RUN.log, so nothing was changed."
  (
    trap '' HUP INT TERM
    trap 'rm -f "$RUN.pid"' EXIT
    switch_over
  ) > "$RUN.log" 2>&1 &
  JOB=$!
  echo "$JOB" > "$RUN.pid"
  trap 'echo "The change is finishing in the background. Its log is $RUN.log"; exit 130' INT TERM
  SHOWN=0
  while kill -0 "$JOB" 2>/dev/null; do
    show_log
    sleep 1
  done
  wait "$JOB"
  CODE=$?
  show_log
  rm -f "$RUN.pid" "$RUN.log"
  exit "$CODE"
}
main </dev/null
WGDASH_SCRIPT
`

const linuxRemove = `sh <<'WGDASH_SCRIPT'
# wgdash: removes the WireGuard tunnel @NAME@ from Linux. Run it as root.
` + linuxCommon + `
main() {
  check_start
  [ -e "$CONF" ] || fail "$CONF is not there, so there is nothing to remove."
  grep -qxF @ID@ "$CONF" || fail "$CONF was not made by this peer's setup script, so it stays."
  # the terminal may hang up when the tunnel stops
  trap '' HUP
  turn_off || fail "Could not stop $IFACE, so nothing was removed. The reason is above."
  if systemd; then systemctl disable "wg-quick@$IFACE"; fi
  put_away_old
  rm -f "$CONF" "$CONF.new" || fail "Could not delete $CONF."
  echo "Removed $IFACE. The WireGuard package stays installed."
  for x in "$CONF".before-wgdash*; do
    if [ -e "$x" ]; then
      echo "The config you had before is still in $x. It has a private key in it, so delete it if you do not need it."
    fi
  done
  if have resolvectl && [ "$(readlink /usr/local/bin/resolvconf)" = "$(command -v resolvectl)" ]; then
    echo "/usr/local/bin/resolvconf stays, since other tunnels may use it for DNS. Delete it if none do."
  fi
}
main </dev/null
WGDASH_SCRIPT
`

// LinuxScripts returns the setup script for this peer and the one that undoes it.
func LinuxScripts(st *store.State, p *store.Peer, env Env, o LinuxOpts) (setup, removal string, err error) {
	if err := o.normalize(); err != nil {
		return "", "", err
	}
	if st.Settings.Endpoint == "" {
		return "", "", &store.ValidationError{Msg: "set the VPS's public endpoint in Settings first"}
	}
	n := st.Network(p.NetworkID)

	copts := confOpts{noDNS: !o.DNS}
	key := "KEY=" + shQuote(p.PrivateKey)
	if p.PrivateKey == "" {
		copts.keyFile = "/etc/wireguard/" + o.Iface + ".key"
		key = fmt.Sprintf(`[ -s %[1]s ] || fail "wgdash does not know this device's private key. Put it in %[1]s, then run this again."
  KEY="$(cat %[1]s)"`, copts.keyFile)
	}
	conf := linuxID(p) + "\n" + clientConf(st, p, env, copts)

	allTraffic := false
	for _, a := range ClientAllowedIPs(st, p) {
		allTraffic = allTraffic || strings.HasSuffix(a, "/0")
	}
	packages := ""
	if allTraffic || strings.Contains(conf, "sysctl") {
		packages += "  have sysctl || PACKAGES=\"$PACKAGES $PROCPS\"\n"
	}
	if strings.Contains(conf, "iptables") {
		packages += "  have iptables || PACKAGES=\"$PACKAGES iptables\"\n"
	} else if allTraffic {
		// wg-quick itself adds a firewall rule when everything goes through the tunnel
		packages += "  have nft || have iptables-restore || PACKAGES=\"$PACKAGES nftables\"\n"
	}
	if strings.Contains(conf, "\nDNS = ") {
		// wg-quick sets DNS through resolvconf, and systemd-resolved can play that part itself. Don't
		// install one: it would take over the DNS settings of a machine that works without it.
		packages += `  if have resolvconf; then :
  elif systemd && systemctl is-active -q systemd-resolved && have resolvectl; then
    mkdir -p /usr/local/bin && ln -sf "$(command -v resolvectl)" /usr/local/bin/resolvconf
  else fail "Setting the DNS server needs resolvconf, which this system does not have. Turn off the VPN's DNS in wgdash and use the new script, or install resolvconf first."
  fi
`
	}
	keepalive := "off"
	if p.Keepalive > 0 {
		keepalive = strconv.Itoa(p.Keepalive)
	}
	fill := strings.NewReplacer(
		"@IFACE@", shQuote(o.Iface),
		"@NAME@", o.Iface+" for "+strings.Join(strings.Fields(p.Name), " "),
		"@ID@", shQuote(linuxID(p)),
		"@KEY@", key,
		"@PACKAGES@", packages,
		"@CONF@", conf,
		"@KEEPALIVE@", keepalive,
		"@ENDPOINT@", shQuote(fmt.Sprintf("%s port %d", st.Settings.Endpoint, n.Port)),
	)
	return plainComments(fill.Replace(linuxSetup)), plainComments(fill.Replace(linuxRemove)), nil
}

// plainComments takes the exclamation marks out of comments, where names end up: an interactive bash
// looks for an old command there and drops the line.
func plainComments(script string) string {
	lines := strings.Split(script, "\n")
	for i, l := range lines {
		if strings.HasPrefix(l, "#") {
			lines[i] = strings.ReplaceAll(l, "!", ".")
		}
	}
	return strings.Join(lines, "\n")
}
