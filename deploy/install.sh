#!/usr/bin/env bash
# wgdash installer and updater for Debian/Ubuntu (apt) and Fedora/RHEL/Alma/Rocky (dnf).
#
# Install or update to the latest release (downloads and verifies it):
#   curl -fsSL https://github.com/wgdash/wgdash/releases/latest/download/install.sh | sudo bash -s -- --endpoint vpn.example.com
# From an unpacked release tarball, or from the repo root after `make build`:
#   sudo ./install.sh [options]
#
# Options:
#   --endpoint HOST   public hostname/IP clients connect to (first install; kept on updates)
#   --bind ADDR       dashboard listen address for a first install (default 127.0.0.1:8080)
#   --https MODE      built-in HTTPS: "auto" (Let's Encrypt; needs a hostname endpoint and port 443
#                     open; using it accepts the Let's Encrypt terms) or "self" (self-signed
#                     certificate). Later: wgdash https self|auto|off, or Security in the dashboard
#   --version TAG     install this release (e.g. v0.2.0) instead of the latest
#   --download        download the release even when a binary sits next to this script
#   --uninstall       stop wgdash and remove it; add --purge to also delete its state and keys
#   -h, --help
#
# Running it again updates in place: state, password and /etc/default/wgdash are kept.
set -euo pipefail

REPO="wgdash/wgdash"
PREFIX_BIN=/usr/local/bin/wgdash
UNIT_DST=/etc/systemd/system/wgdash.service
STATE_DIR=/var/lib/wgdash
ENV_FILE=/etc/default/wgdash

ENDPOINT="" BIND="" HTTPS="" VERSION="" DOWNLOAD=0 UNINSTALL=0 PURGE=0

die() { echo "error: $*" >&2; exit 1; }
say() { echo "==> $*"; }
need_value() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --endpoint) need_value "$@"; ENDPOINT="$2"; shift 2 ;;
    --bind) need_value "$@"; BIND="$2"; shift 2 ;;
    --https) need_value "$@"; HTTPS="$2"; shift 2 ;;
    --version) need_value "$@"; VERSION="$2"; shift 2 ;;
    --download) DOWNLOAD=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,19p' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
[[ -z "$HTTPS" || "$HTTPS" == auto || "$HTTPS" == self ]] || die "--https must be auto or self"
[[ $EUID -eq 0 ]] || die "run as root (sudo)"
command -v systemctl >/dev/null || die "systemd is required"

# ---------------------------------------------------------------------------- uninstall
if [[ $UNINSTALL -eq 1 ]]; then
  say "stopping wgdash"
  systemctl disable --now wgdash >/dev/null 2>&1 || true
  if [[ -x $PREFIX_BIN ]]; then
    # removes the interfaces, routes, rules and nft table wgdash created
    WGDASH_STATE="$STATE_DIR/state.json" "$PREFIX_BIN" down || true
  fi
  rm -f "$PREFIX_BIN" "$UNIT_DST" /etc/sysctl.d/90-wgdash.conf
  systemctl daemon-reload
  if [[ $PURGE -eq 1 ]]; then
    rm -rf "$STATE_DIR" "$ENV_FILE"
    echo "wgdash removed, including its state and keys."
  else
    echo "wgdash removed. State and keys are kept in $STATE_DIR (use --uninstall --purge to delete them)."
  fi
  echo "IP forwarding stays on until the next reboot; the wireguard-tools and nftables packages were left installed."
  exit 0
fi
[[ $PURGE -eq 0 ]] || die "--purge only works together with --uninstall"

# ---------------------------------------------------------------------------- find or download the release
TMP=""
cleanup() { [[ -z "$TMP" ]] || rm -rf "$TMP"; }
trap cleanup EXIT

BIN="" UNIT=""
SELF="${BASH_SOURCE[0]:-}"
if [[ $DOWNLOAD -eq 0 && -z "$VERSION" && -n "$SELF" && -f "$SELF" ]]; then
  HERE="$(cd "$(dirname "$SELF")" && pwd)"
  for c in "$HERE/wgdash" "$HERE/../bin/wgdash" "$HERE/bin/wgdash"; do
    if [[ -x "$c" ]]; then BIN="$c"; break; fi
  done
  for c in "$HERE/wgdash.service" "$HERE/../deploy/wgdash.service" "$HERE/deploy/wgdash.service"; do
    if [[ -f "$c" ]]; then UNIT="$c"; break; fi
  done
fi

if [[ -z "$BIN" || -z "$UNIT" ]]; then
  case "$(uname -m)" in
    x86_64|amd64) ARCH=amd64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    *) die "no release for architecture $(uname -m) – build from source (make dist)" ;;
  esac
  command -v curl >/dev/null || die "curl is required to download the release"
  command -v sha256sum >/dev/null || die "sha256sum is required to verify the release"
  BASE="https://github.com/$REPO/releases/latest/download"
  [[ -z "$VERSION" ]] || BASE="https://github.com/$REPO/releases/download/$VERSION"
  TARBALL="wgdash-linux-$ARCH.tar.gz"
  TMP="$(mktemp -d)"
  say "downloading wgdash ${VERSION:-(latest release)} for $ARCH"
  curl -fsSL --retry 3 -o "$TMP/$TARBALL" "$BASE/$TARBALL" || die "download failed: $BASE/$TARBALL"
  curl -fsSL --retry 3 -o "$TMP/SHA256SUMS" "$BASE/SHA256SUMS" || die "download failed: $BASE/SHA256SUMS"
  grep -E "[ *]$TARBALL\$" "$TMP/SHA256SUMS" > "$TMP/sum" || die "the release has no checksum for $TARBALL"
  (cd "$TMP" && sha256sum -c --quiet sum) || die "checksum mismatch for $TARBALL – not installing"
  tar -xzf "$TMP/$TARBALL" -C "$TMP"
  BIN="$TMP/wgdash-$ARCH/wgdash"
  UNIT="$TMP/wgdash-$ARCH/wgdash.service"
  [[ -x "$BIN" && -f "$UNIT" ]] || die "unexpected release archive layout"
fi

NEW_VERSION="$("$BIN" version 2>/dev/null || true)"
[[ -n "$NEW_VERSION" ]] || die "$BIN does not run on this machine (wrong architecture?)"
OLD_VERSION=""
[[ ! -x $PREFIX_BIN ]] || OLD_VERSION="$("$PREFIX_BIN" version 2>/dev/null || true)"
if [[ -n "$OLD_VERSION" ]]; then
  say "updating wgdash $OLD_VERSION -> $NEW_VERSION"
else
  say "installing wgdash $NEW_VERSION"
fi

# ---------------------------------------------------------------------------- packages and kernel settings
if command -v wg >/dev/null && command -v nft >/dev/null && command -v ip >/dev/null && command -v ss >/dev/null; then
  : # everything wgdash drives is already there
else
  say "installing packages"
  if command -v apt-get >/dev/null; then
    apt-get update -q
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q wireguard-tools nftables iproute2
  elif command -v dnf >/dev/null; then
    dnf install -y -q wireguard-tools nftables iproute
  else
    die "unsupported distro: install wireguard-tools, nftables and iproute2 manually, then run this again"
  fi
fi
modprobe wireguard 2>/dev/null || true
echo wireguard > /etc/modules-load.d/wireguard.conf

cat > /etc/sysctl.d/90-wgdash.conf <<SYSCTL
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
net.ipv4.conf.all.src_valid_mark = 1
# keep accepting router advertisements on the WAN while forwarding (SLAAC-configured VPSes)
net.ipv6.conf.all.accept_ra = 2
net.ipv6.conf.default.accept_ra = 2
SYSCTL
WAN_IF="$(ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
[[ -z "$WAN_IF" ]] || echo "net.ipv6.conf.$WAN_IF.accept_ra = 2" >> /etc/sysctl.d/90-wgdash.conf
sysctl -q --system || true

# ---------------------------------------------------------------------------- binary, unit, configuration
# install(1) unlinks the old file first, so replacing the running binary is safe
install -m 755 "$BIN" "$PREFIX_BIN"
install -m 644 "$UNIT" "$UNIT_DST"
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
if [[ ! -f $ENV_FILE ]]; then
  cat > "$ENV_FILE" <<ENV
WGDASH_BIND=${BIND:-127.0.0.1:8080}
# Built-in HTTPS is chosen under Security in the dashboard, or with: wgdash https self|auto|off
# WGDASH_TLS=self                 # only the default until it is chosen there
# WGDASH_SECURE_COOKIE=1          # set when a reverse proxy serves the dashboard over HTTPS
# WGDASH_TRUSTED_PROXIES=127.0.0.1  # set when a reverse proxy is in front, so client addresses are real
# WGDASH_UPDATE_CHECK=0           # stop the dashboard from asking GitHub for new releases
ENV
elif [[ -n "$BIND" ]]; then
  echo "note: $ENV_FILE already exists; --bind ignored (edit WGDASH_BIND there)"
fi
BIND="$(sed -n 's/^WGDASH_BIND=//p' "$ENV_FILE" | tail -n 1)"
BIND="${BIND:-127.0.0.1:8080}"

export WGDASH_STATE="$STATE_DIR/state.json"
# First install: wgdash picks an interface name, UDP port and subnet that do not collide with
# WireGuard tunnels already on this server, and says so (existing tunnels are left untouched).
FIRST_NET="$("$PREFIX_BIN" init 2>"$STATE_DIR/.init-notes" || true)"
INIT_NOTES="$(grep '^note: ' "$STATE_DIR/.init-notes" 2>/dev/null | sed 's/^note: //' || true)"
rm -f "$STATE_DIR/.init-notes"
WG_PORT="$(echo "$FIRST_NET" | awk '{print $2}')"
WG_PORT="${WG_PORT:-51820}"
[[ -z "$ENDPOINT" ]] || "$PREFIX_BIN" set-endpoint "$ENDPOINT"
# saved in the state; the service follows it when it starts below
if [[ -n "$HTTPS" ]]; then
  "$PREFIX_BIN" https "$HTTPS" >/dev/null || die "could not turn on HTTPS ($HTTPS); \"auto\" needs --endpoint with a hostname"
fi
GENERATED_PW=""
if ! grep -q '"admin_hash": "scrypt' "$WGDASH_STATE" 2>/dev/null; then
  GENERATED_PW="$(head -c 32 /dev/urandom | base64 | tr -d '/+=\n' | cut -c 1-20)"
  echo "$GENERATED_PW" | "$PREFIX_BIN" set-password --stdin >/dev/null
fi

systemctl daemon-reload
systemctl enable wgdash >/dev/null 2>&1
systemctl restart wgdash

# ---------------------------------------------------------------------------- make sure it came up
OK=0
for _ in 1 2 3 4 5; do # long enough to notice a crash loop (the unit restarts after 3s)
  sleep 1
  if systemctl is-active --quiet wgdash; then OK=1; else OK=0; fi
done
if [[ $OK -ne 1 ]]; then
  echo
  echo "wgdash did not stay running. Last log lines:" >&2
  journalctl -u wgdash -n 25 --no-pager >&2 || true
  exit 1
fi

echo
if [[ -n "$OLD_VERSION" ]]; then
  echo "==> wgdash updated to $NEW_VERSION (was $OLD_VERSION), listening on $BIND"
else
  echo "==> wgdash $NEW_VERSION is running on $BIND"
fi
if [[ -n "$INIT_NOTES" ]]; then
  echo "$INIT_NOTES" | sed 's/^/    /'
fi
[[ -z "$GENERATED_PW" ]] || echo "    admin password: $GENERATED_PW   (change it in Settings, or: wgdash set-password)"
if [[ -z "$OLD_VERSION" ]]; then
  echo "    open $WG_PORT/udp in your provider's firewall (plus one port per extra network)"
  if [[ "$BIND" == 127.0.0.1:* ]]; then
    echo "    from your machine: ssh -L 8080:127.0.0.1:${BIND##*:} root@<vps>   then open http://localhost:8080"
  fi
fi
if journalctl -u wgdash --since "-30 sec" --no-pager 2>/dev/null | grep -q "apply: "; then
  echo "    note: applying the configuration reported errors – see: journalctl -u wgdash -n 40"
fi
if [[ -z "$OLD_VERSION" ]]; then
  echo "    then turn on two-factor codes or add a passkey under Security"
fi
echo "    update later with: sudo wgdash update     locked out: sudo wgdash reset-login"
