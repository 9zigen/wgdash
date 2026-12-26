# Changelog

Release notes for wgdash. The dashboard shows a new version's section before you update, and the
running version's section afterward.

## v0.1.36

- The project moved to [github.com/wgdash/wgdash](https://github.com/wgdash/wgdash). The installer, `wgdash update`, the update check and the links in the dashboard now use the new address. Older versions keep updating: GitHub forwards the old address. If you saved the install command in a script, replace `9zigen/wgdash` with `wgdash/wgdash`.
- **Traffic paths is a map now.** Select a network under **Routing → Traffic paths** and follow its traffic through the VPS to the internet, the other networks and the LANs behind their peers, and see what the internet can reach. Point at a box in **Network links** and the map shows the line that would open or close.
- In Safari, a checkbox no longer jumps up when you tick it.
- The highlight in the access matrix follows the mouse at once, also with many peers.
- The access matrix says "blocked" instead of "via VPS" for a peer whose own AllowedIPs send internet traffic into the tunnel while its internet access is switched off, and for every peer that would leave through a VPS without an internet interface. The firewall dropped this traffic already.

## v0.1.35

- **HTTPS is a setting now.** Choose a self-signed certificate or Let's Encrypt under **Security → HTTPS**; it takes effect at once, without a restart or editing a file. `WGDASH_TLS` still works, as the default until you choose.
- **New commands:** `wgdash https self|auto|off` and `wgdash access local|vpn|public`. Without an argument they show what is on, every address the dashboard answers on, and the certificate with its expiry date and fingerprint.
- **A failed Let's Encrypt request says why, and is repeated every 15 minutes.** The certificate is requested as soon as port 443 is served, and the Security tab shows the reason if that fails, for example that the hostname points to another address. Until the certificate exists, port 443 answers with the self-signed one.
- An address that serves HTTPS answers plain HTTP on the same port with a redirect, so old bookmarks keep working. When turning HTTPS on moves your own page, it shows the new address and the certificate's fingerprint, and stays open while you check the browser's warning. Paste the fingerprint the warning shows and it tells you whether it is the same certificate.
- The self-signed certificate is replaced by itself before it expires and when a network is added. That needed a restart before.
- Connections that send nothing are closed after a while, and failed TLS handshakes from internet scanners no longer fill the log.

Security:

- Turning HTTPS on signs everyone out, so no session from the unencrypted time stays valid. Turning it off asks for the password.
- **Port 443 stays on the VPS when its public IPv4 is forwarded to a peer.** Before, turning on Internet access could send the dashboard's port to that peer until the next change.
- Sign-in attempts are now limited per /64 for IPv6 and across all internet addresses together, and a flood of passkey requests can no longer block passkey sign-in. The shared limit leaves out passkeys and addresses you signed in from before, so guesses from elsewhere cannot keep you out.
- A change of HTTPS or access that cannot be completed leaves the dashboard on the addresses it had and the HTTPS choice as it was, instead of leaving no way in.
- With `WGDASH_BIND` on all addresses and access set to VPN peers, the service could fail to start, depending on which address was bound first.
- The "always use HTTPS" instruction to browsers now lasts a day instead of six months, because HTTPS can be switched off with one click.

## v0.1.34

- **Adding a peer is shorter.** Pick what you are connecting, give it a name, and the role fills in the rest, summed up in a sentence or two. **Change details** opens the full form. The config window shows the connection waiting, and lights up when the device first connects.
- **The peer form draws where traffic goes**: this peer, the VPS, and every network by what the peer can do there. Type an address or a name, or click a network, to see where it ends up and why, before you save.
- **Scenarios show your own setup** as small maps, with what is still missing and who is connected.
- **Isolate peers** also covers traffic sent from a peer's public IPv6 prefix. New connections that come in through an exit peer to other peers of an isolated network are blocked as well.
- A LAN that overlaps with another one is pointed out while you type, and a new site asks for its LAN.
- Explanations are larger, and grey text is darker in light mode. Networks without internet are marked "private only".
- The access matrix is grouped by network.
- The dashboard downloads about 70% less, and a tab that was open during an update loads the new version by itself. **Reload open tabs once after this update**: they do not have that yet.

## v0.1.33

- **Set up a Linux machine with one script.** A peer's config window has a new **Linux** tab, for a server, a gateway such as Proxmox, or a desktop. The script installs WireGuard, starts the tunnel now and at every boot, and checks that it connects. After a change to the peer, run the new script to update the same tunnel.
- An update that does not start or cannot reach the VPS puts the old config back, even if your SSH session drops halfway. The script does not replace a config that belongs to something else, and there is a script to undo it.
- **Routing keeps a reminder of devices that need their new config** after you link two networks, until you mark it done.
- The config window gives advice for the tab you are on, remembers that tab for each peer, and has a "Not connecting?" checklist for scripts.
- Copy buttons work when the dashboard is opened over plain HTTP through the VPN.
- IPv6 addresses with a zone (`fe80::1%eth0`) are refused as endpoint or DNS server, because the text after `%` could add lines to configs. If you have one saved, wgdash asks you to correct it the next time you save.
- Gateway configs clean up all their firewall rules when the tunnel stops, even if one of them is already gone.
- The Activity tab explains traffic from a peer's own internet address, which is usually a short burst after its config changed.

## v0.1.32

- **Moving a peer to another network warns you first.** The peer gets a new address and goes offline until it has its new config, so the form says so and opens that config after saving.
- **Saving says when a peer needs its new config**, for example after switching from Split to Full. The message stays for 15 seconds and has a **Show config** button.
- The LAN diagram is right for an exit peer set to Routed: its Linux config still hides visitors from its own network behind its own address.
- The LAN diagram says when a custom AllowedIPs list keeps a visitor out, and which network to add.
- The Close button of a dialog scrolls into view when you reach it with the keyboard, and success and warning messages are easier to read in light mode.
- Full tunnel names the exit peer whose address websites see, and internet addresses added to Split are no longer shown as private networks only.

## v0.1.31

- **Adding a LAN names the devices that need a new config.** The gateway was the only one mentioned before, so other peers could end up without a way to the LAN. The peer form and the message after saving now list them.
- **The peer form no longer suggests a device is offline when it isn't.** A peer without internet through the VPN still uses its own connection, and the form says so. The switch is now called **Allow internet via VPN**.
- Keyboard focus no longer ends up behind the Save bar in long dialogs.
- The text under Split and Custom says so when a default route in AllowedIPs sends the internet through the VPN.
- A new Site starts in a network that doesn't isolate its peers, if there is one.
- Saving with an invalid network takes you to the field that needs fixing.
- Smaller things: a larger click area for the Close button in dialogs, long peer names on two lines in the diagrams, and mode buttons that stay in place on phones.

## v0.1.30

- **The peer form shows what each mode does.** **Internet & routing** and **LAN behind this peer** have small diagrams with your own peers and networks: what goes through the tunnel, whose address a LAN device sees, and where its reply goes. Each mode also says when to pick it.
- The diagrams follow the firewall. They say when nobody can connect to a LAN yet, when a peer can only reply to a network, when a typed network belongs to no other peer or is not linked, and when the settings would leave a device without internet.
- **New Site peers start on Masquerade (NAT)** instead of Routed. It works on any device, while Routed needs the peer to be the LAN's router. Existing peers keep their setting.
- The form flags entries that are not networks before you save, and says when a LAN change needs the config on that peer re-imported.
- Turning **Internet via VPN** off and on again brings back full tunnel and the public IP settings. In both mode pickers, the arrow keys now select.
- On phones, the peer form no longer cuts off fields at the right edge.

## v0.1.29

- **Linked networks can reach a LAN behind a Linux gateway.** With **Masquerade (NAT)** on, the exported config translated only the peer's own network. A visitor from a linked network, or from a LAN behind another peer, reached the gateway but got no reply from the devices behind it. The config now covers them all. If you have such a gateway, export its config again and replace the file; if you added NAT lines by hand, leave them out. Routed gateways and MikroTik scripts don't change.
- After you link networks, the message also names full-tunnel gateways with **Masquerade (NAT)** on, since their config lists the networks too.

## v0.1.28

- The project moved to [github.com/9zigen/wgdash](https://github.com/9zigen/wgdash). The installer, `wgdash update`, the update check and the links in the dashboard now use the new address. Older versions keep updating: GitHub forwards the old address. If you saved the install command in a script, replace `9zigen/wireguard-vps` with `9zigen/wgdash`.
- The README has new router recipes (one VLAN through the VPS, a router in two networks, reaching a home LAN from a phone) and current screenshots, including the Activity and Host tabs.

## v0.1.27

- **One-way network links.** In **Routing → Network links**, each box now lets the network in that row connect to the one in that column. Tick one box and the other side can only reply; tick both for a link that works both ways. Existing links keep working both ways. After linking networks, the message names the peers that need their config again.
- **Isolate peers now covers LANs.** Peers in an isolated network can no longer reach the LANs behind each other. Before, only the peers' own addresses were blocked. If you rely on that access, turn isolation off for that network. Peers in linked networks still reach those LANs.
- The access matrix shows a connection only when both peers have a route to each other. Before, it ignored a missing route on the far side, which custom routes can cause.
- **Undo** after changing a link reverses only that change, not later ones.

## v0.1.26

- Saving no longer fails with "wg0: cannot create the interface" when `wg0` was created but never set up, for example because wgdash was stopped halfway. wgdash now takes such an interface over. One that has a key, an address or peers, like a wg-quick tunnel, is still left alone.
- A dot at the end of the public endpoint (`vpn.example.com.`) is dropped when you save it, since not every WireGuard client accepts it. If you exported configs with the dot, re-import them or fix the endpoint on the device.

## v0.1.25

- The Activity headline leads with peers that cannot connect ("2 peers down · 2 to watch"), and their cards come first. A card counts as a peer down when it is about one of your peers failing to connect (old config, possibly an old config, wrong source address, gone quiet) and that peer is not online now. Cards keep their own amber or red.

## v0.1.24

- A peer that has gone quiet stays a **Gone quiet** card even when its last traffic was dropped for its address: that does not stop handshakes, so it is not why the peer is quiet. The address now shows as a second fix ("Also: …") with **Edit peer**, and the card's times agree.
- **Possibly an old config** is amber under Worth knowing, keeps **Show config**, says "if it cannot" in its fix, and keeps its caveat visible on phones.
- The time range has one pair of names, **24 hours** and **Whole log**. Searching for one peer, or opening the log from a card with older evidence, widens to the whole log and says so.
- Traffic dropped for its source address reads **Dropped** in the log, as on the cards. Opening the log from a card about a peer searches by the peer's name, so its summary shows.
- "Clears when…" moves into a card's Evidence. While a peer's summary is shown, its card is not repeated above it.

## v0.1.23

- A **Possibly an old config** card for a peer that is down no longer hedges: it says "Re-import the config on Pixel phone: it has not connected for 2 d 16 h", offers **Show config**, and clears when the peer connects.
- A card's evidence leaves out the device's own IPv6 noise, so its first row is the one that proves the problem.
- The filters and the line under the title count the same thing, attempts, as the cards do. Times on cards use one style ("2 d 4 h ago").
- The time range is a small **24 h ▾** menu next to the search, so the filters stand on their own.
- A peer's summary includes its card's reasoning. On phones, Worth knowing stays open when it holds a card about a peer that is down.
- Screen readers hear a card's label and peer as two things, and "Why?" is no longer read as part of the fix.

## v0.1.22

- The Activity log and its filter counts show the **last 24 hours** by default, the same window as the line under the title, so the numbers agree. A **Last 24 hours / Whole log** switch in the toolbar widens it, and cards and peer summaries that rest on older events open the whole log.
- Refusals from an address a peer has since moved away from, or from a carrier-shared address, no longer make a red **Old config** card. They show as **Possibly an old config** under Worth knowing, with the date the peer last used that address.
- Searching for a peer with a problem leads with how long it has been down and what is wrong ("Not connected for 2 d · Wrong source address"), then the fix on its own line.
- Finished sessions in the log read "Was online 45 min".
- On phones, a card's explanation opens with **Why?**, and Worth knowing folds to its heading, so the log is about one screen down instead of two.

## v0.1.21

- A peer the kernel has forgotten (after a reboot or an interface restart) no longer shows as **Never connected** when the connection log saw it: the Peers tab and the Activity tab say "Idle · last seen 2d ago (connection log)".
- Each Activity card is named after its cause: a quiet peer whose handshakes are refused is an **Old config**, and one whose traffic came from an unlisted address is a **Wrong source address**. Every card says when it clears ("Clears when Pixel phone connects").
- Unknown clients with the wrong keys share one card that lists their addresses. A card with a single log row links straight to the log.
- A burst of address changes keeps its **Address keeps changing** card for a day, not an hour.
- Searching for a peer with a problem shows the card's own fix (Show config or Edit peer) in its summary.
- **Show config** from a card says what to do with the config and when the card clears, and warns when no public endpoint is set, since the config would point at a placeholder.
- **Edit peer** from a wrong-source card says the device needs no change, and the message after saving matches the card.
- The 24-hour line counts new connections and address changes. The log says what its filter counts cover. Finished sessions show a muted check, and harmless refusals are called "Harmless" everywhere.
- On phones the filters sit in two rows instead of scrolling, and the cards use more of the width.

## v0.1.20

- An **old config** card no longer asks you to re-import a peer that is connected right now. Refusals from its address while it is online now read as another device behind the same router (or a second copy of its config) trying too, under Worth knowing.
- A peer in a long session is no longer shown as **gone quiet** while the live status is still loading or could not load.
- **Edit peer** offers to add a network only when the traffic came from a private address (such as 192.168.88.15). Traffic from a public address now asks you to turn on NAT for the tunnel on the device, and an address of the VPN itself asks you to check its routing.
- Traffic the server dropped for its source address, but could not tie to a peer, no longer says to re-import a config.
- The Activity tab's diagnosis now has its own tests, run by `make test` and in CI.

## v0.1.19

- The Activity tab opens on **open problems**, one card per source, in two groups:
  - **Needs action:** an **old config** at a peer's address (with **Show config**), a **deleted peer** whose device still has its tunnel, a peer sending from a **wrong source address** (with **Edit peer**), and any other problem this page has a fix for.
  - **Worth knowing:** a peer that has **gone quiet**, a **misconfigured client** at an address no peer uses, and a peer whose **address keeps changing** (usually one config on two devices).
- Each card leads with what to do ("Re-import the config on Pixel phone"), then why, then what it rests on ("1 refusal (4 attempts), latest 16h ago"). **Evidence** opens the rows behind it on the card, with a link to the full log below. Cards clear by themselves once the problem stops, so there is nothing to dismiss.
- A peer that has gone quiet says why when the log knows: its last traffic came from an address it may not use, or its handshakes are being refused.
- **Edit peer** from such a card opens straight on "LAN behind this peer", says which address the traffic came from, and offers to add its network (for example 192.168.88.0/24) in one click.
- The title counts what needs fixing and what to watch ("1 to fix · 4 to watch"). The log below has its own heading, settings and Clear; searching for a peer points to its card.
- After a peer's config or edit dialog closes, and after going back from a narrowed log, the keyboard is back where it was.

## v0.1.18

- The chosen filter on the Activity tab stays a solid fill in dark mode and when you point at it (v0.1.17 lost it in dark mode). A red dot on **Refused** marks refusals in the last 24 hours.
- The links in the 24-hour summary open the log narrowed to the last 24 hours, so "4 refusals" shows those 4; a **Last 24 hours** button clears that.
- A refusal from an address a deleted peer used says so: probably that device, still trying with its old tunnel.
- The keyboard stays put: after narrowing the log it is on the way back, and after going back it is on the chosen filter. Screen readers hear which view is shown, not only how many rows.
- On phones the filters are taller, an unknown client's address can be tapped to follow it, and a search for one peer no longer repeats its name on every row.

## v0.1.17

- Searching for a peer explains it from the whole log, not only the last 24 hours, and says when the latest refusal came ("most recently 2d ago"). A peer whose only refusal is a few days old now gets its fix instead of a guess about unknown clients.
- The chosen filter on the Activity tab is a solid fill, easy to tell apart in light and dark.
- Every button that narrows the log offers a way back, and that button does the same as the browser's Back.
- On phones each row shows the peer above what happened, so explanations use the full width; the filter row fades at its edge to show it scrolls; the settings recap under the title moves out of the way.
- Peer names and addresses you can click to narrow the log have a dotted underline.

## v0.1.16

- The Activity tab logs **New address** only when a peer's IP address changes, not when only its port does. Routers and mobile networks change the source port freely, so one peer could fill the log with hundreds of port changes. Port-only rows already in the log are removed when wgdash starts.
- Refused handshakes from unknown clients now say what they most likely were:
  - **From an address a peer connects from:** probably that device, or another one behind the same router, with an old config. Searching for the peer says so too, with a button to show those refusals.
  - **A WireGuard client set up wrongly:** a key that is not a peer but knows this server's key (only a config for this server does), or a wrong server key that keeps retrying or comes back later.
  - **A scan:** one short burst from an address no peer uses, shown in gray.
- A new **Harmless** view holds scans and a peer's own IPv6 link-local packets, so **Refused** lists only refusals worth a look. The 24-hour summary counts rows the way the views do ("4 refusals (22 attempts) · 2 harmless").
- Searching for a peer also lists the refusals from its address, so the list shows what the peer's summary describes.
- The browser's Back button undoes a filter or search, and editing the address bar updates the view. Clicking a peer or an address in the log scrolls back to the top of the log and offers a way back.
- On phones the log stays inside its panel: the filters scroll sideways, and a folded session shows its time range.

## v0.1.15

- IPv6 link-local packets a device sends over the tunnel by itself (from `fe80::` addresses, for example router discovery) show in gray as harmless on the Activity tab, instead of as red refusals. They no longer count in the 24-hour summary, and searching for the peer no longer suggests adding a subnet for them.

## v0.1.14

- The Activity tab uses the plain gray panel: it is the only panel on the page, so it has no neighbour to stand apart from.

## v0.1.13

- A new **Activity** tab keeps a connection log: when each peer connected, moved to a new address, or went quiet, with the address it came from. It keeps 1,000 events by default, across restarts, and you can change that on the page (100 to 10,000); once it is full, each new event overwrites the oldest.
- Optionally, the log also records handshakes the server refused, with what they usually mean: a key that is not a peer (a removed peer, or a config made for another server), a config made for a different server key or a scanner, or a peer sending from an address it may not use. Repeats from the same address are counted on one line.
- The top of the log sums up the last 24 hours (refused handshakes, address changes, connections), with links to the matching view. The log is grouped by day, headings stay in view while you scroll, and a connection that has ended takes one line ("Online 45 min from 09:12"). Views for **Refused** and **New address** replace the old Problems view, and the filter and search are kept in the address bar, so a reload or a link opens the same view.
- Searching for a peer shows whether it is connected right now and the likeliest reason it is not: refusals that name the peer come first (for example, traffic from an address that is not in its allowed addresses, with the subnet to add), then refused attempts from unknown clients on its network, which is usually where a device with a wrong key shows up. Clicking a peer's name, or an unknown client's address, narrows the log to it, and the log's own options sit behind a **Log settings** button.
- On phones, each tab in the top navigation takes the width its label needs, so longer names such as "Networks" are no longer cut off.

## v0.1.12

- The MikroTik export's modes are tiles that say what each one does, with the one that fits this peer marked "Suggested". The setup steps are numbered with their commands set apart, the script says when a change has updated it, and the dialog's subtitle matches the open tab.
- Long peer names, notes and network names in the peer table are shortened, with the full text on hover, so the table no longer scrolls sideways on wide screens.
- The peer status takes one line ("Online · 20s ago"). The client's address moved to the tooltip and the peer's config dialog, which leaves more room for names and routing.
- With reduced motion turned on in your system, nothing slides or scales and looping animations stop, while colour changes still fade briefly.
- Screen readers hear each switch by its title, with the explanation as its description, and the top navigation is a single set of tabs.
- Pages other than Peers and Networks, the QR code and the MikroTik export load the first time you open them, so the dashboard starts with less to download. Libraries ship in their own files, so after an update your browser re-downloads only the dashboard's own code.
- The checkboxes in the network links matrix and the peer table, and the button that shows all subnets, are easier to hit on touch screens.

## v0.1.11

- The peer table also sorts by name, network and address. Names sort the way people count (dev-9 before dev-10), and addresses sort numerically.

## v0.1.10

- A site with many LAN subnets shows the first two in the peer list, with a small button to show the rest, so a long list no longer runs into the next column.
- Long client addresses (such as IPv6 endpoints) in the peer status are shortened, with the full address on hover, so the transfer column stays in view.
- The MikroTik export says which LAN subnets use the VPS for internet in Full mode and which keep the ISP, and remembers the script options per peer in your browser.

## v0.1.9

- Easier to see. Switches, checkboxes and text fields have clearer edges on every panel, so an unchecked switch no longer looks disabled. The selected option in choices like Full / Split / Custom is a raised white segment. Panels stand out a little more from the page in light mode, and denied cells in the access matrix are visible.
- Warnings and status tags carry more colour than the decorative panels, so the dry-run notice no longer blends into the stat cards. Neighbouring panels use clearly different tones.
- On the Host tab, the settings that need the host firewall stay readable while it is off, with a note saying how to change them.
- The Host tab's Audit buttons now apply only their own change. Before, they also applied edits that were still waiting in the form.
- Select several peers to enable, disable or delete them together, and sort the peer table by status or traffic. The search field and the Add peer button show their keyboard shortcuts (<kbd>/</kbd> and <kbd>N</kbd>).
- Green, amber and red now only mean status. Network egress, exit nodes and "update available" use neutral labels with icons.
- Every page has proper headings and its own browser tab title, and standing notices such as dry-run mode are no longer announced to screen readers on every load.

## v0.1.8

- **Host tab: protect the VPS itself.** An optional host firewall drops every new connection except SSH, WireGuard, the dashboard and the ports you open. Before you apply it, it shows which listening services it would close. `sudo wgdash firewall off` is the way back in from the console.
- The Host tab can also slow down SSH guessing, dropping addresses that open too many new SSH connections, and harden the kernel's network settings: no ICMP redirects or source routing, SYN cookies on.
- **Host audit.** Checks SSH password and root sign-in, brute-force protection, automatic security updates, a pending restart and the dashboard sign-in, and gives the command to fix each finding.
- **Tighter service sandbox.** The systemd unit restricts system calls, address families and devices. Run the installer again to get the new unit; `wgdash update` replaces only the binary.
- **Simpler peer form.** For a phone, laptop or server the form shows just the name, network and routing. LAN, public IP and advanced settings wait behind "More options", and the buttons stay in view at the bottom of long forms. A missing peer name is explained next to the field.
- **See the peer connect.** The config dialog shows "Waiting for the first handshake", then switches to "Connected" with the client's address as soon as the device comes online. The connection line turns green when the device connects and amber when it is stuck, and the peer's status turns into a check the first time it connects. If nothing arrives within 45 seconds, the dialog lists what to check: the endpoint, the UDP port in your provider's firewall, the tunnel switch and the device clock, with a link to Troubleshooting.
- Clearer peer status. Online, idle, never connected and disabled each have their own marker, and the labels take their state colour (green online, amber idle). Idle peers show when they were last seen, peers that never connected show no traffic numbers, and the "Peers online" card shows every peer's status at a glance.
- **Quicker peer list.** Click a peer's name to edit it, press <kbd>N</kbd> to add a peer and <kbd>/</kbd> to search. A search that finds nothing offers to show all peers again. The current speed is always shown under the transfer totals, so rows no longer change height as traffic starts and stops.
- Adding a network works like adding a peer: pick what it is for, then fill in the details. Interface, MTU, IPv6 subnet and client DNS wait behind "More options", which shows their current values.
- Scenario buttons share one style. When a peer already holds the public IPv4, the home-router scenario says so instead of showing a disabled button.
- **Safer changes.** Closing the peer or network form with unsaved input asks first, and so does disabling a peer that receives public addresses. Enabling or disabling a peer can be undone from its notification. Linking or unlinking two networks says what changed and can be undone the same way.
- **Weightier deletes.** Deleting a peer says it cannot be undone and whether the peer is connected right now. Routers and sites that carry public addresses or LANs ask you to type their name. Deleting a network that still has peers lists them and asks you to type its name. Rotating keys is marked as destructive.
- **Safer Settings.** Each card saves only its own fields. Save is enabled only after a change and Discard undoes it, and unsaved edits survive switching tabs. Changing the public endpoint first explains that existing client configs keep using the old address.
- The header shows when the configuration was last applied ("Applied 2m ago"). Changes still apply on their own. It turns into a red "Apply failed – retry" only when the last apply had errors, and the error notice has a Retry button too.
- **Better on phones and mid-size screens.** On a phone, peers are listed as compact rows with status, the QR button and actions in view, instead of a table that scrolled sideways, and networks are compact rows with their actions in reach. The tab bar shows short labels under the icons, icon buttons are larger on touch screens, several setup notices fold into one strip with a count, and the stat cards take less room. Panels leave more width for their content, and code blocks and tags stand out on the coloured panels. Between phone and wide desktop the peer list stays compact, and the table folds the network and address under the peer name so the config and actions buttons are always in view.
- **A softer, calmer look.** Panels are told apart by soft pastel fills instead of borders and shadows. The stat cards, scenarios, settings and dialog sections each have their own tone, notices are filled tints, and nothing is boxed inside a box. Copy buttons answer in place with "Copied" instead of a notification in the corner.
- Colour is used where it means something. The top navigation marks the current page with a violet tint and keyboard focus with a solid violet fill, without an outline.
- Easier to read and use with a keyboard or screen reader. Dimmed text is easier to read in both themes, text fields, checkboxes and switches have clearly visible edges, and keyboard focus is clearly visible in both themes, including on delete buttons. Every form field is labelled for screen readers.

## v0.1.7

- **Backup and restore.** Download the whole configuration (networks, peers and their keys, links, server settings) as one file from **Settings**, optionally protected with a passphrase, and restore it there or with `wgdash restore`. Sign-in settings are never part of a backup.
- **Release notes in the dashboard.** The update notice shows what a new version contains, and after updating you see what changed.
- **A quieter update notice.** A small marker in the header replaces the full-width banner once you have seen it.
- **Smoother interface.** Tabs slide and fade, dialogs grow out of the button that opened them and resize smoothly, buttons respond to presses, and each tab remembers its own scroll position.
- **Security and Settings use the full page width** instead of a narrow column.
- Buttons and links show a pointer cursor and a clear hover state; the page no longer shifts sideways when a scrollbar appears.
- **Peer configs no longer scroll sideways.** The config dialog keeps one width on both tabs, long `PostUp` lines and RouterOS commands wrap with an indent instead of scrolling (copying and downloading still give the original lines), and on phones the MikroTik mode picker fits the screen.

## v0.1.6

- **MikroTik Site mode** for routers that only bridge their LAN to other sites. Only the VPN networks go through the tunnel; the router's internet connection, NAT and firewall are left alone. It is the default for peers without a public address.
- **One-click QR code.** Each row of the peers table has a button that opens the QR code and config directly.
- The project is now under the MIT license, and the license text is included in the release tarballs.

## v0.1.5

- **MikroTik Regular WAN: keep inbound on the ISP address working.** An option sends replies to connections that arrive on the ISP uplink back out that uplink, so the old address keeps answering while DNS moves.
- The Regular WAN script creates an address list with the tunnel address and the VPS public IPv4, for use in port-forward rules.

## v0.1.4

- Form fields with and without a hint now line up.
- A clearer message when passkeys cannot be used because the dashboard was opened by IP address.
- Refreshed screenshots.

## v0.1.3

- **MikroTik Regular WAN mode.** The tunnel becomes the router's internet uplink under your existing firewall, with optional failover across several ISP uplinks.
- Firewall and NAT rules are placed by item id, which works in imported scripts.

## v0.1.2

- **Installing next to an existing WireGuard setup.** The first network picks a free interface name, UDP port and subnet instead of colliding with `wg0`, 51820 or `10.8.0.0/24`.
- Thin, themed scrollbars.
- Reorganised README with a quick start, reference tables and troubleshooting.

## v0.1.1

First public release.

- WireGuard networks with per-network egress (VPS NAT, exit peer, none), site-to-site routing, network links and peer isolation.
- Public IPv4 passthrough and routed public IPv6 prefixes for a peer.
- Dashboard with QR codes, config downloads, key rotation, an access matrix and a preview of everything applied to the host.
- MikroTik RouterOS script export.
- Two-factor codes, passkeys, an allowlist of networks, VPN-only and public dashboard access, built-in HTTPS and a sign-in log.
- Update notice in the dashboard and `wgdash update`.
