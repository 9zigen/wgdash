<div align="center">

<img src="docs/logo.svg" width="96" height="96" alt="wgdash logo">

<h1>wgdash</h1>

<p>A self-hosted WireGuard server for your VPS, with a web dashboard and routing between networks.</p>

<p>
<a href="https://github.com/wgdash/wgdash/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/wgdash/wgdash?sort=semver&color=22c55e"></a>
<a href="https://github.com/wgdash/wgdash/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wgdash/wgdash/actions/workflows/ci.yml/badge.svg?branch=main"></a>
<a href="go.mod"><img alt="Go version" src="https://img.shields.io/github/go-mod/go-version/wgdash/wgdash?color=7c5ce6"></a>
<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/wgdash/wgdash?color=7c5ce6"></a>
</p>

<p><a href="#quick-start"><b>Install</b></a> · <a href="#what-it-does"><b>Features</b></a> · <a href="#scenarios"><b>Scenarios</b></a> · <a href="#routing-recipes"><b>Routing</b></a> · <a href="#dashboard-access-and-security"><b>Security</b></a> · <a href="#reference"><b>Reference</b></a> · <a href="#troubleshooting"><b>Troubleshooting</b></a></p>

</div>

<img alt="A demo of wgdash: a peer is added from the dashboard, its QR code is shown for the WireGuard app, the access matrix says who reaches whom, and the peers table shows who is connected" src="docs/hero.webp" width="100%">

You install one binary on a VPS and open the dashboard. The rest is done in the browser.

- **A peer in a minute.** Pick what you are connecting, then scan the QR code or run the setup script for Linux or MikroTik.
- **Several networks, each with its own way out.** Internet traffic leaves through the VPS, through a peer at home, or not at all.
- **You decide who reaches whom.** Networks are closed to each other until you link them, and the dashboard shows the result for every peer.
- **Nothing is hidden.** Every command and firewall rule wgdash applies to the host can be read before and after.

No Docker, no database and no wg-quick: a single static Go binary with the dashboard built in.

<details>
<summary>Screenshots: the peers page in light and dark</summary>

![Peers](docs/peers.png)

![Peers, dark theme](docs/peers-dark.png)

</details>

## What it does

- Runs several networks. Each one is its own WireGuard interface (`wg0`, `wg1`, …) with its own subnet (IPv4 plus optional IPv6) and UDP port.
- Lets each network choose its egress. Internet traffic leaves through **VPS NAT**, through an **exit peer** (a home box, another VPS, a residential line), or is **blocked** for a private mesh.
- Connects sites. A peer can advertise the LAN subnets behind it; the VPS routes them into the tunnel and pushes them to every peer that can reach them.
- Controls which networks may talk to each other with a link matrix, both ways or one way. Everything else is dropped.
- Can isolate peers, blocking traffic between a network's clients and to the LANs behind them.
- Gives peers public addresses. It forwards the VPS's public IPv4 1:1 to a peer and routes public IPv6 prefixes to it without NAT.
- Denies inbound traffic by default. The internet reaches only the peers you gave a public address.
- Sets client routing per peer: full tunnel, split tunnel (AllowedIPs computed from what the peer can reach), or custom. Internet access can be switched off for a single peer.
- Shows live handshakes, transfer and throughput in the dashboard, with QR codes and `.conf` downloads, bring-your-own public keys, key rotation, setup scripts for Linux and MikroTik RouterOS, light and dark themes, and a preview of every command and firewall rule it applies.
- Keeps a connection log of peers connecting, changing address and going quiet, and optionally the handshakes the server refused (unknown keys, wrong server keys, scanners).
- Protects sign-in with two-factor codes, passkeys, an allowlist of networks, built-in HTTPS and a sign-in log.

| | |
|---|---|
| ![Access matrix and applied plan](docs/routing.png) | ![Peer form](docs/add-peer.png) |

## Quick start

You need root access to a VPS running Debian, Ubuntu, Fedora or a RHEL-family distribution (amd64 or arm64), with systemd and a kernel that includes WireGuard (Linux 5.6 or newer).

### 1. Install

On the VPS:

```bash
curl -fsSL https://github.com/wgdash/wgdash/releases/latest/download/install.sh | sudo bash -s -- --endpoint vpn.example.com
```

Replace `vpn.example.com` with the hostname or IP address your devices will connect to.

The installer:

- downloads the latest release and verifies it against the release's `SHA256SUMS`;
- installs `wireguard-tools`, `nftables` and `iproute2` if they are missing, and turns on IP forwarding;
- installs `/usr/local/bin/wgdash` and a hardened systemd unit, and checks that the service stays up;
- prints a generated **admin password** and the **UDP port to open** in your provider's firewall (51820 by default, plus one port per network you add later).

An existing WireGuard setup is left alone. If `wg0`, UDP 51820 or `10.8.0.0/24` is already taken by a running interface or a config in `/etc/wireguard`, wgdash gives its first network the next free interface name, port and subnet, and the installer tells you which.

<details>
<summary>Other ways to install</summary>

**From a release tarball**, if you want to look before running anything:

```bash
tar xzf wgdash-linux-amd64.tar.gz && cd wgdash-amd64
sudo ./install.sh --endpoint vpn.example.com
```

**From source** (needs Go 1.26+ and Node 22+). Build, then copy the tarball to the VPS:

```bash
git clone https://github.com/wgdash/wgdash.git && cd wgdash
make dist        # dist/wgdash-linux-{amd64,arm64}.tar.gz, SHA256SUMS, install.sh
scp dist/wgdash-linux-amd64.tar.gz root@your-vps:
```

</details>

### 2. Open the dashboard

The VPS doesn't need a desktop or a browser. The dashboard listens on `127.0.0.1:8080` on the VPS, and you reach it from your own computer through an SSH tunnel.

1. On your computer, open the tunnel and leave it running:

   ```bash
   ssh -L 8080:127.0.0.1:8080 root@your-vps
   ```

2. In your browser, open `http://localhost:8080` and sign in with the admin password the installer printed.

If port 8080 is taken on your computer, change the first number (`ssh -L 18080:127.0.0.1:8080 root@your-vps`) and open `http://localhost:18080`.

The tunnel keeps working whatever you configure later, so it is always a way back in.

### 3. Add your first peer

Click **Add peer**, pick what you are connecting (a device, a home router, a site, a server), give it a name and save. On a phone, scan the QR code with the WireGuard app. On a Linux machine, use the **Linux** tab: it gives you one script that installs WireGuard, starts the tunnel now and at boot, and checks that it connects. The **MikroTik** tab gives you a RouterOS script. For anything else, download the `.conf` file.

![Role picker](docs/roles.png)

Then go to **Security** and turn on two-factor codes or add a passkey.

## Scenarios

The **Networks** page has one-click shortcuts for these three setups.

![Scenarios](docs/scenarios.png)

### 1. Home router with the VPS's static IP

This is fully transparent, for IPv4 and IPv6. The router peer gets:

- **Public IPv4 passthrough.** The VPS address is DNATed 1:1 to the router, and the router's outbound traffic is SNATed to that address. Inbound connections arrive with their real source IP. Ports the VPS itself listens on (SSH, the WireGuard ports, anything else `ss` detects) stay on the VPS, so you can't lock yourself out. You can add more under **Settings → Public addresses**. The dashboard asks for confirmation before it forwards an address.
- **Routed public prefixes**, for example a /56 your provider routes to the VPS. They go to the router **without NAT**, with inbound allowed, and you delegate them to your LAN on the router. wgdash warns when a prefix is only *on-link* on the VPS, because that would need an NDP proxy.
- **Full tunnel**, locked, so replies go back through the VPS.

**MikroTik as the home router.** The peer's config dialog has a **MikroTik** tab that generates a RouterOS 7 script (`.rsc`). The script adds a *new* WireGuard interface next to whatever the router already has.

- In test and full mode nothing existing is changed. The script uses its own routing table and routing rules, appended after yours. Private destinations (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) stay on the main table, so existing tunnels keep their routes.
- Every object is tagged `comment="wgdash <iface>"`. The script first removes its own earlier objects, so it is safe to re-run, and an **undo script** removes everything it added.
- The dialog marks the mode that fits the peer as *Suggested*: **Test** for a peer with a public address, **Site** for one without. It remembers the options you set (mode, interface name, port, subnets, uplinks) per peer in your browser, so regenerating a script later starts from what you used.
- **Test mode** is the safe first step. The public IPv4 and IPv6 reach your network, and replies to connections that came in through the VPS go back through it (connection marks, excluded from FastTrack). The LAN's IPv4 internet stays on your ISP.
- **Full mode** sends internet traffic through the VPS for the subnets you list under **Subnets that use the VPS for internet**, using wgdash's own routing table and firewall rules for the tunnel. Subnets you leave out keep using your ISP, so one VLAN can have the static IP while the rest of the house stays as it is. The list is pre-filled from the peer's **LAN behind this peer**, but the two are separate: that setting decides what VPN devices can reach, this one decides whose internet moves to the VPS.
- **Site mode** is for a router that only bridges its LAN to the other sites (scenario 2). Only the VPN networks go through the tunnel; the router's internet connection, NAT and firewall stay as they are.
- **Regular WAN mode** makes the tunnel the router's internet uplink. The interface joins your WAN interface list, so your existing firewall, NAT and port-forward rules apply to it, and wgdash adds none of its own. Two `/1` routes send all internet traffic through the tunnel without changing your ISP default route. You can list several ISP uplinks (a PPPoE interface, a gateway address), and the tunnel moves to the next one when one fails. Port forwards must stop matching the ISP's public address. The script creates an address list (`wgdash-wg-vps-public`, holding the tunnel address and the VPS public IPv4) to use as `dst-address-list` in your dst-nat rules, which covers visitors from the internet and LAN clients alike. An option keeps connections that still arrive on the ISP's own address working by sending their replies back out that uplink.
- In test and full mode the firewall drops new connections arriving through the VPS, except port forwards (`dst-nat … in-interface=wg-vps`), an optional DMZ host and VPN peers. Inbound IPv6 to the LAN is opt-in.
- One router can join several networks. Add a peer for it in each network and run one script per peer, each with its own interface name and listen port. A script only removes objects tagged with its own interface name, so they don't disturb each other.

Export the router's configuration first (`/export file=before-wgdash`) and start in test mode.

![MikroTik export](docs/mikrotik.png)

### 2. Bridge two or more LANs without internet

Use a network with egress *none*. Each site advertises its LAN subnet. Pick **Routed** for a site that is its LAN's router (no NAT, real addresses on both sides); keep **Masquerade (NAT)**, the default, for any other device. The other sites get those subnets in their split-tunnel AllowedIPs. Nothing in the network can reach the internet. On a MikroTik, use the **Site** mode of the MikroTik tab. On Linux, use the script from the **Linux** tab; it includes the forwarding rules.

### 3. Both at once

Put the home router (static IP and IPv6) and the sites in one VPS-NAT network, and switch **internet off** for the sites. Internet access is a per-peer setting: those peers can only reach VPN destinations (networks, site LANs, public prefixes), and nftables enforces it. You can also keep a separate bridge network and link it under **Routing**.

**Routing → Access matrix** shows who can open connections to whom, how each peer reaches the internet, and what is reachable from the internet. It is computed from the same rules wgdash applies.

## Routing recipes

| Goal | How |
|---|---|
| Classic VPN, internet exits from the VPS | Network egress **VPS NAT**, peers on **Full tunnel** |
| Reach only private resources | Peer routing **Split tunnel** |
| Exit through your home connection | Create a network *via-home*, add the home box as a peer, set egress **Exit peer → home box**. Run the generated config on it with `wg-quick` (it includes forwarding and NAT PostUp rules). Clients in that network use full tunnel. |
| Office or home LAN reachable from your phone or laptop | Add the LAN's router as a peer and list its subnets, for example `192.168.10.0/24`, under **LAN behind this peer**. Leave **Masquerade (NAT)** on, or choose **Routed** when that peer is the LAN's gateway (otherwise add a route on the LAN router back to the VPN subnets). Devices in the same network (unless it isolates peers), or in a linked one, get the subnets in their split-tunnel config; re-import it after you change the list. |
| Servers that road-warriors can reach but that have no internet | Network *servers* with egress **None**. In **Routing → Network links**, tick *roadwarriors → servers*. |
| Only one VLAN of a MikroTik uses the VPS for internet | MikroTik tab, **Full** mode, and list only that VLAN's subnet under **Subnets that use the VPS for internet**. The other subnets keep the ISP and stay reachable from the VPN if they are under **LAN behind this peer**. |
| A router with the static IP that also joins a no-internet bridge network | Two peers for the same router: one in the VPS-NAT network (Test or Full mode), one in the bridge network (Site mode, a second interface name such as `wg-sites` and another listen port). |
| Guests who can't see each other | Turn on **Isolate peers** for the network |
| Devices you can reach but that can't see each other or you | Turn on **Isolate peers** for their network, keep your own device in another one, and in **Routing → Network links** tick only *yours → theirs*. Re-import split-tunnel configs on both sides afterwards. |

## Dashboard access and security

Everything in this section lives on the **Security** tab.

![Security tab](docs/security.png)

### Where the dashboard is reachable

The dashboard always listens on the loopback address (`127.0.0.1:8080`) over plain HTTP, for SSH tunnels and reverse proxies. You can add more places without a restart:

| Setting | The dashboard also listens on |
|---|---|
| **This server only** (default) | Nothing else. |
| **VPN peers** | Each network's server address, for example `http://10.8.0.1:8080`. A firewall rule makes that port answer only through the tunnels. |
| **Internet** | Port 443 on every address of the VPS. Requires built-in HTTPS. |

From the console, `sudo wgdash access local|vpn|public` does the same, and `sudo wgdash access` lists the addresses the dashboard answers on.

If you put your own HTTPS reverse proxy (Caddy, nginx) in front of `127.0.0.1:8080`, set `WGDASH_SECURE_COOKIE=1` and `WGDASH_TRUSTED_PROXIES=127.0.0.1` in `/etc/default/wgdash`.

### Sign-in protection

- **Two-factor codes** (TOTP). Scan the QR code with an authenticator app, and from then on the password also needs a 6-digit code. You get eight one-time recovery codes.
- **Passkeys.** Sign in with a fingerprint, face or security key instead of the password. Once a passkey is registered you can turn password sign-in off entirely.
  - Browsers only allow passkeys over HTTPS or on `http://localhost`. The SSH tunnel counts as `localhost`.
  - A passkey works only on the hostname it was created on.
- **Allowed networks.** Only the networks on this list, for example your VPN subnets, can reach the dashboard at all. Everything else is refused before the sign-in page. Loopback always gets through, so the SSH tunnel stays a way in, and a list that excludes your own address is rejected.
- A **sign-in activity** log and a **Sign out everywhere else** button.
- Sign-in attempts are limited to 10 in five minutes per address (per /64 for IPv6), and to 100 from all internet addresses together. The shared limit does not apply to the SSH tunnel and VPN peers, to passkeys, or to an address you signed in from before, so a flood of guesses from the internet cannot keep you out.
- Adding or removing a passkey, turning two-factor off and turning password sign-in off all ask for the password again.

### Built-in HTTPS

Choose it under **Security → HTTPS**, or from the console. It takes effect at once, without a restart.

```bash
sudo wgdash https self     # or: auto, off
sudo wgdash https          # what is on, where the dashboard answers, and the certificate
```

| Choice | What you get |
|---|---|
| **Self-signed** (`self`) | A certificate wgdash makes itself, on every address except localhost, including the VPN addresses. Your browser warns once; compare the SHA-256 fingerprint it shows with the one on the Security tab or from `wgdash https`. The certificate is replaced by itself before it expires and when a network is added. |
| **Let's Encrypt** (`auto`) | A certificate browsers trust, for the endpoint hostname, renewed automatically. It is served on port 443 once access is set to **Internet**. The endpoint must be a hostname that points to this server, and port 443 must be reachable from the internet. Choosing it accepts the [Let's Encrypt Subscriber Agreement](https://letsencrypt.org/repository/). |
| **Off** (`off`) | Plain HTTP. Enough through an SSH tunnel, and for VPN peers, whose traffic the tunnel already encrypts. |

- With Let's Encrypt, the certificate is requested as soon as port 443 is served. If that fails, the Security tab says why, for example that the hostname points to another address, and the request is repeated every 15 minutes. While Let's Encrypt is on, the endpoint has to stay a hostname.
- Until a Let's Encrypt certificate exists, and when the dashboard is opened by IP address, port 443 answers with the self-signed certificate.
- With Let's Encrypt, the VPN addresses stay on plain HTTP: a public certificate cannot name a private address.
- An address that serves HTTPS answers plain HTTP on the same port with a redirect, so old bookmarks keep working.
- When you switch from the dashboard and your own address changes between HTTP and HTTPS, the page shows the new address and the fingerprint, and opens the new address in another tab so both stay in view. Paste the fingerprint from the browser's warning and it says whether it is the same certificate.
- Turning HTTPS on signs everyone out, because sessions from before travelled unencrypted. A page on localhost stays signed in. Turning it off asks for the password, and so does switching from self-signed to Let's Encrypt, which takes HTTPS away from the VPN addresses. A page whose address goes back to plain HTTP signs in again there.
- With Let's Encrypt, browsers are told to insist on HTTPS for this hostname for a day. After you turn HTTPS off, a browser that used it refuses plain HTTP on that name, on any port, until the day is over; the IP address and the SSH tunnel keep working.
- If a change cannot be completed, for example because the certificate cannot be written, the dashboard stays on the addresses it had, the HTTPS choice goes back to what it was, and nobody is signed out.
- When a new network or endpoint makes wgdash replace the self-signed certificate, the page that made the change shows the new fingerprint before you reopen it.

The installer takes `--https self|auto` for the same choice. `WGDASH_TLS` in `/etc/default/wgdash` is only the default until you choose in the dashboard or with `wgdash https`.

## Protecting the VPS

The **Host** tab looks after the machine itself, separately from the VPN. Everything on it is off until you turn it on, and every change asks for your password.

![Host tab](docs/host.png)

- **Host firewall.** Drops every new connection to the VPS except SSH (the ports `sshd` is configured for), the WireGuard ports, the dashboard where you made it reachable, ping, and the ports you list. Before you apply it, it shows which listening services it would close. Forwarding to peers, including a forwarded public IPv4, is not affected. The rules live in wgdash's own nftables table, so they work alongside ufw, firewalld or Docker; a port has to be open in both to be reachable.
- **Slow down SSH guessing.** An address that opens more than 10 new SSH connections a minute is dropped until it backs off.
- **VPN peers may reach every service.** Off by default, so peers see the same open ports as the internet.
- **Kernel network hardening.** Ignores ICMP redirects and source-routed packets, stops sending redirects and turns on SYN cookies.
- **Audit.** Checks SSH password and root sign-in, brute-force protection, automatic security updates, a pending restart, the service sandbox and the dashboard's own sign-in. wgdash never edits `sshd_config` or installs packages, so those findings come with a command for you to run.

The dashboard refuses a firewall that would close the port you are using to reach it. If something else gets cut off, run this on the VPS console:

```bash
sudo wgdash firewall off
```

## Updating and uninstalling

The dashboard checks GitHub for new releases twice a day. When it finds one, it shows a notice with the release notes, and a small marker stays in the header until you update. **Settings → Software** has the details, the notes for the running version and a *Check now* button. Nothing is installed automatically. After an update the dashboard tells you what changed. All notes are in [CHANGELOG.md](CHANGELOG.md).

To update, run on the VPS:

```bash
sudo wgdash update          # download, verify the checksum, replace the binary, restart the service
wgdash update -check        # only report; exits 10 when an update is available
```

Peers stay connected through an update, because the WireGuard interfaces live in the kernel and are re-synced rather than recreated. State, keys, the password and `/etc/default/wgdash` are left as they are.

Re-running the installer also updates, and it refreshes the systemd unit and sysctl settings as well. Use it when the release notes mention changes to them.

To turn the check off, set `WGDASH_UPDATE_CHECK=0` in `/etc/default/wgdash`. The dashboard then makes no outbound requests, except when `WGDASH_TLS=auto` fetches certificates.

### Backup and restore

**Settings → Backup and restore** downloads a single file with every network, peer and key plus the server settings, optionally encrypted with a passphrase, and restores from such a file. A restore replaces the networks and peers on the server, and asks for the admin password and a confirmation first.

Sign-in settings (password, two-factor codes, passkeys, allowed networks) are never included in a backup, so restoring one on a new server keeps that server's own login.

From the shell:

```bash
sudo wgdash backup > wgdash-backup.json     # set WGDASH_BACKUP_PASSPHRASE to encrypt it
sudo wgdash restore wgdash-backup.json && sudo systemctl reload wgdash
```

An unencrypted backup contains every private key in readable form. Store it like a password.

To uninstall, run the installer with `--uninstall`. It stops the service and removes the interfaces, routes, rules and firewall table wgdash created, along with its binary and unit. State and keys in `/var/lib/wgdash` are kept unless you add `--purge`.

## Reference

### Installer options

| Option | Meaning |
|---|---|
| `--endpoint HOST` | Public hostname or IP that clients connect to. Kept on updates. |
| `--bind ADDR` | Dashboard listen address for a first install (default `127.0.0.1:8080`). |
| `--https auto\|self` | Built-in HTTPS; see [Built-in HTTPS](#built-in-https). |
| `--version vX.Y.Z` | Install that release instead of the latest. |
| `--download` | Download the release even when a binary sits next to the script. |
| `--uninstall` | Stop and remove wgdash. Add `--purge` to also delete its state and keys. |

### Commands

```
wgdash serve [-bind ADDR]     run the dashboard (applies state on start; SIGHUP re-applies)
wgdash init                   create the state for a new install; prints interface, UDP port and subnet
wgdash set-password [-stdin]  set the admin password
wgdash set-endpoint HOST      set the public hostname or IP clients connect to
wgdash apply                  re-apply state to the host
wgdash down                   remove every interface, route, rule and nft table wgdash created
wgdash peer-conf NAME         print a peer's client config
wgdash update [-check]        install the latest release and restart the service
wgdash backup                 print a backup of the configuration (WGDASH_BACKUP_PASSPHRASE encrypts it)
wgdash restore FILE           restore a backup; the login is not changed
wgdash firewall on|off|status the host firewall; "off" is the way back in from the console
wgdash reset-login            remove 2FA, passkeys and the allowed-networks list (keeps the password)
wgdash https [off|self|auto]  built-in HTTPS; without an argument, what is on and the certificate
wgdash access [local|vpn|public]  where the dashboard is reachable; "public" needs HTTPS
wgdash tls-fingerprint        SHA-256 fingerprint of the self-signed certificate
wgdash version
```

`set-password`, `set-endpoint`, `https` and `access` take effect on a running service without a restart.

### Environment

Set these in `/etc/default/wgdash` and restart the service.

| Variable | Default | Meaning |
|---|---|---|
| `WGDASH_BIND` | `127.0.0.1:8080` | Address the dashboard always listens on. |
| `WGDASH_TLS` | off | `auto` or `self`: the HTTPS default until it is chosen in the dashboard or with `wgdash https`; see [Built-in HTTPS](#built-in-https). |
| `WGDASH_TRUSTED_PROXIES` | none | Reverse proxies whose `X-Forwarded-For` is believed, for example `127.0.0.1`. |
| `WGDASH_SECURE_COOKIE` | off | Set to `1` when a reverse proxy serves the dashboard over HTTPS. |
| `WGDASH_UPDATE_CHECK` | on | Set to `0` to stop checking GitHub for releases. |
| `WGDASH_STATE` | `/var/lib/wgdash/state.json` | State file. |
| `WGDASH_RUN_DIR` | `/run/wgdash` | Runtime directory for generated WireGuard configs. |
| `WGDASH_DRY_RUN` | off | Set to `1` to never touch the host (development). |

## Troubleshooting

**"wg0: cannot create the interface … not managed by wgdash".** Something else already uses that interface name, so wgdash left it alone. (If the interface was created but never set up, wgdash takes it over by itself.) Either stop the old tunnel (`sudo systemctl disable --now wg-quick@wg0`, then click the re-apply button in the dashboard), or keep it and give the wgdash network a different interface name, port and subnet under **Networks**. New installs avoid this automatically.

**Peers connect but nothing is forwarded.** If the host runs another firewall with a `drop` policy on forwarding (ufw, firewalld, Docker), that firewall must allow the traffic too. An accept in wgdash's chain can't override a drop in another chain. For ufw: `ufw route allow in on wg0` and `ufw allow 51820/udp`.

**Peers never connect.** Check that the network's UDP port is open in your provider's firewall, and that the endpoint under **Settings** is an address clients can actually reach.

**The Linux setup script doesn't connect.** `sudo wg show` lists the tunnel and its last handshake; `sudo journalctl -u 'wg-quick@*' -n 30` says why it did not start. If it is up without a handshake, the machine can't reach the endpoint over UDP, or its clock is wrong. *Already set up in …* means this peer runs under another interface name on that machine: use that name in the **Linux** tab. If the script stops because of `resolvconf`, turn off **Use the VPN's DNS**.

**A client can't connect and you don't know why.** Turn on **Activity → Log settings → Log refused handshakes**, try again, then open the Activity tab: a card at the top names each open problem (an old config, a deleted peer still trying, a misconfigured client, a peer gone quiet) with what to do, and searching for the peer shows the same diagnosis. Each refusal from an unknown client is marked as coming from a peer's address, as a misconfigured WireGuard client, or as a scan, which you can ignore. A refusal for an *unknown key* means the client's key isn't a peer here: re-import its config, or check you didn't delete and recreate the peer. A *wrong server key* means the client's config names a different server public key. Traffic *from an address it may not use* means the peer's allowed addresses are missing a subnet, typically a LAN behind a router. Packets from an `fe80::` address are the device's own IPv6 housekeeping and harmless; to stop them, turn off IPv6 on its WireGuard interface. Logging refusals needs a kernel with dynamic debug (`CONFIG_DYNAMIC_DEBUG`), which standard Debian and Ubuntu kernels have.

![Activity tab](docs/activity.png)

**Locked out of the dashboard.** On the VPS:

- `sudo wgdash set-password` sets a new admin password.
- `sudo wgdash reset-login` removes two-factor codes, passkeys and the allowed-networks list, turns password sign-in back on and signs everyone out. The password is kept.

**Something else.** `journalctl -u wgdash -n 50` shows what the service did, and **Routing → Applied plan** shows exactly what it runs on the host.

## How it works on the host

- Interfaces are created with `ip link add … type wireguard`, configured with `wg syncconf` so existing sessions stay up, and tagged with the alias `wgdash-managed`. wgdash never touches an interface without that alias.
- Site subnets get routes in `main` tagged `proto 177`, so wgdash can flush its own routes without touching yours.
- Exit-peer egress uses policy routing. Table `51800+N` holds a default route via the network's interface, and `ip rule`s at priorities `20000–20999` send that subnet's traffic there. A `suppress_prefixlength 0` rule keeps more specific routes (other VPN networks, site LANs) working. **It fails closed**: if the exit peer is down, that traffic is dropped rather than leaking out of the VPS.
- Public IPv4 passthrough uses a `prerouting` DNAT with `return` rules for kept ports, and a per-peer `snat` placed before the network masquerade. Routed public prefixes are never masqueraded.
- Forwarding policy, NAT and MSS clamping live in a single nftables table, `inet wgdash`, which is replaced atomically on each apply.
- The host firewall is an `input` chain with `policy drop` in the same table. It always accepts SSH, so a wrong port list cannot lock you out of the shell.
- The connection log compares WireGuard's status every 10 seconds and is kept in `/var/lib/wgdash/connections.json`, 1,000 events by default (set under **Activity**); once full, the oldest are overwritten. Refused handshakes are WireGuard kernel debug messages: with the option on, wgdash turns on just those messages through dynamic debug and reads them from the journal (`journalctl -k`). Turning the option off, or stopping the service, turns them off again.
- State lives in `/var/lib/wgdash/state.json` (mode 0600, because it holds private keys). Every change is validated against the whole state before it is written atomically. The service re-applies the state on start, so it survives reboots.

## Security notes

- Generated client private keys are stored on the server so they can be shown as QR codes. For sensitive devices, paste the device's own **public key** when you create the peer; the private key then never touches the VPS.
- Sessions use HMAC-signed, HttpOnly, SameSite=Strict cookies. Changes need a custom header (CSRF protection), sign-in attempts are rate-limited per client address, and a strict Content Security Policy is set. Changing the password signs out every session.
- Two-factor secrets, recovery-code hashes and passkey public keys live in the state file and are never sent to the browser. Passkey sign-in requires user verification (PIN or biometric) and is bound to the dashboard's origin. Passkey verification is implemented in this repository ([internal/auth/webauthn.go](internal/auth/webauthn.go)) rather than by a third-party library.
- The systemd unit runs with a restricted capability set and a read-only system. That is why updates are installed by a command you run, not by the dashboard.

## Development

```bash
make dev    # Go backend in dry-run on :8080 + Vite on http://localhost:5173 (hot reload, /api proxied)
make test   # go vet, go test (includes an `nft -c` syntax check if run as root with nft installed), tsc, Vitest
make lint   # gofmt, go vet, Prettier, tsc – the formatting and static checks CI enforces
make hooks  # run those checks on every commit (once per clone)
make build  # bin/wgdash with the dashboard embedded
make dist   # release assets: tarballs for amd64 and arm64, SHA256SUMS, install.sh
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers the checks, the pre-commit hook and the code conventions.

Before `make dev`, set a password: `WGDASH_DRY_RUN=1 WGDASH_STATE=./dev-state.json go run ./cmd/wgdash set-password`. Dry-run mode never touches the host, and **Routing → Applied plan** shows exactly what would run.

The backend is Go 1.26 with the standard library (`net/http` routing) plus `golang.org/x/crypto` (Curve25519 keys, scrypt, the Let's Encrypt client) and `golang.org/x/term`. On the host it drives `ip`, `wg` and `nft`. The frontend is React 19, TypeScript, Vite, Tailwind CSS v4, [shadcn/ui](https://ui.shadcn.com) (new-york style, Radix primitives), TanStack Query and lucide icons, embedded with `go:embed`.

```
cmd/wgdash/          CLI entry point, listeners and certificates
internal/store/      state model, validation, persistence, key generation
internal/render/     pure functions: wg configs, client configs, nftables, ip routes/rules, MikroTik and Linux setup scripts
internal/system/     applies the plan to the host, reads `wg show` status, inspects the host on first install
internal/api/        HTTP API, sessions, access control, embedded SPA serving
internal/auth/       TOTP, recovery codes and passkey (WebAuthn) verification
internal/connlog/    connection log: sessions from `wg show` snapshots, refused handshakes from kernel messages
internal/update/     release check and self-update
web/                 React + shadcn/ui dashboard (src/components/ui are shadcn components)
deploy/              install.sh, systemd unit
```

To add more shadcn components, run `cd web && npx shadcn@latest add <component>`. `components.json` is already set up.

CI builds a release when a `v*` tag is pushed. The release notes are that version's section of [CHANGELOG.md](CHANGELOG.md), which is also compiled into the binary, so add the section before tagging.

## License

[MIT](LICENSE). The release tarballs include the license text.
