// Package connlog keeps the WireGuard connection log: peers connecting, moving to a new
// address and going quiet, and handshakes the kernel refused.
//
// WireGuard itself keeps no history. Connections are worked out by comparing successive
// snapshots of `wg show all dump` (Tracker). Refused handshakes only show up as kernel debug
// messages, which ParseKernel turns into events. The package is pure: it never touches the host.
package connlog

import (
	"encoding/json"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// Kinds of event.
const (
	Connected    = "connected"    // a handshake after the peer was offline
	Roamed       = "roamed"       // still online, but from a new host (a new port alone is not logged)
	Disconnected = "disconnected" // no handshake for OnlineWindow
	Rejected     = "rejected"     // the kernel refused a handshake or packet
)

// Reasons for a Rejected event, from the kernel message.
const (
	UnknownKey  = "unknown-key"  // the client's key is not a peer of this interface (or a replay)
	BadMAC      = "bad-mac"      // made for another server key, or not WireGuard at all
	BadSource   = "bad-source"   // a peer sent from an address outside its allowed IPs
	BadResponse = "bad-response" // a handshake response the server cannot match
)

// OnlineWindow is how recent the last handshake must be for a peer to count as online. It
// matches the dashboard: WireGuard re-handshakes every 2 minutes while traffic flows.
const OnlineWindow = 180

// foldWindow: a refusal from the same address for the same reason within this time is
// counted on the earlier line instead of adding a new one, so a scanner fills one line.
const foldWindow = 3600

type Event struct {
	At        int64  `json:"at"`
	Kind      string `json:"kind"`
	Reason    string `json:"reason,omitempty"`
	Iface     string `json:"iface"`
	NetworkID string `json:"network_id,omitempty"`
	PeerID    string `json:"peer_id,omitempty"`
	Peer      string `json:"peer,omitempty"` // the name at the time, kept after the peer is deleted
	Endpoint  string `json:"endpoint,omitempty"`
	// From is the previous endpoint for Roamed, and the address the peer used for BadSource.
	From  string `json:"from,omitempty"`
	Count int    `json:"count,omitempty"` // folded refusals; 0 or 1 means once
	// First is when the first of folded refusals came (At is the latest), so a burst's length
	// tells a client retrying every few seconds from a one-off probe. 0 means At.
	First int64 `json:"first,omitempty"`
}

// ------------------------------------------------------------------ log

// Log is the bounded event history, kept in a JSON file between runs. When it is full, each
// new event overwrites the oldest.
type Log struct {
	mu     sync.Mutex
	path   string
	max    int
	events []Event // oldest first
	dirty  bool
	saved  time.Time
}

// Open loads the history kept at path ("" = memory only), keeping at most max events.
func Open(path string, max int) *Log {
	l := &Log{path: path, max: max}
	if path != "" {
		if b, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(b, &l.events)
		}
	}
	// versions before 0.1.16 logged a new source port as a move; drop those
	n := len(l.events)
	l.events = slices.DeleteFunc(l.events, func(e Event) bool {
		return e.Kind == Roamed && e.From != "" && hostOf(e.From) == hostOf(e.Endpoint)
	})
	l.dirty = len(l.events) != n
	l.trim()
	return l
}

// Add records events. Refusals repeating an earlier one within foldWindow are counted on it.
func (l *Log) Add(evs ...Event) {
	if len(evs) == 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, e := range evs {
		if e.Kind == Rejected && l.fold(e) {
			continue
		}
		if e.Count == 0 {
			e.Count = 1
		}
		if e.Kind == Rejected && e.First == 0 {
			e.First = e.At
		}
		l.events = append(l.events, e)
	}
	l.trim()
	l.dirty = true
	// a scanner can trigger a refusal every second: write at most every few seconds
	if time.Since(l.saved) > 5*time.Second {
		l.save()
	}
}

// fold counts e on a recent matching refusal and moves that line to the end. Caller holds mu.
func (l *Log) fold(e Event) bool {
	host := hostOf(e.Endpoint)
	for i := len(l.events) - 1; i >= 0 && i >= len(l.events)-100; i-- {
		o := l.events[i]
		if e.At-o.At > foldWindow {
			break
		}
		if o.Kind != Rejected || o.Reason != e.Reason || o.Iface != e.Iface || o.PeerID != e.PeerID ||
			o.From != e.From || hostOf(o.Endpoint) != host {
			continue
		}
		o.Count = max(o.Count, 1) + 1
		if o.First == 0 {
			o.First = o.At
		}
		o.At, o.Endpoint = e.At, e.Endpoint
		l.events = append(append(l.events[:i:i], l.events[i+1:]...), o)
		return true
	}
	return false
}

// SetMax changes how many events are kept. Lowering it drops the oldest at once.
func (l *Log) SetMax(max int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if max < 1 || max == l.max {
		return
	}
	l.max = max
	if len(l.events) > max {
		l.trim()
		l.dirty = true
		l.save()
	}
}

// trim drops the oldest events beyond max. Caller holds mu.
func (l *Log) trim() {
	if n := len(l.events) - l.max; n > 0 {
		l.events = l.events[n:]
	}
}

// Max is how many events are kept.
func (l *Log) Max() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.max
}

// List returns the events, newest first.
func (l *Log) List() []Event {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]Event, len(l.events))
	for i, e := range l.events {
		out[len(out)-1-i] = e
	}
	return out
}

// LastSeen is, by peer ID, the last time the log saw each peer working: connecting, moving,
// going quiet, or sending traffic WireGuard dropped for its address (which needs a live tunnel).
// The kernel forgets handshakes when an interface restarts; the log does not.
func (l *Log) LastSeen() map[string]int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := map[string]int64{}
	for _, e := range l.events {
		if e.PeerID == "" || (e.Kind == Rejected && e.Reason != BadSource) {
			continue
		}
		out[e.PeerID] = max(out[e.PeerID], e.At)
	}
	return out
}

// Clear forgets every event.
func (l *Log) Clear() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.events = nil
	l.dirty = true
	l.save()
}

// Flush writes pending events to disk.
func (l *Log) Flush() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.dirty {
		l.save()
	}
}

func (l *Log) save() { // caller holds mu
	l.saved = time.Now()
	if l.path == "" {
		l.dirty = false
		return
	}
	b, err := json.Marshal(l.events)
	if err != nil {
		return
	}
	tmp := l.path + ".tmp"
	if os.WriteFile(tmp, b, 0o600) == nil && os.Rename(tmp, l.path) == nil {
		l.dirty = false
	}
}

func hostOf(endpoint string) string {
	if ap, err := netip.ParseAddrPort(endpoint); err == nil {
		return ap.Addr().Unmap().String()
	}
	return endpoint
}

// ------------------------------------------------------------------ tracker

// Peer is what the tracker needs to know about a configured peer.
type Peer struct {
	ID, Name, NetworkID, Iface string
}

// Status is one peer's line of `wg show all dump`.
type Status struct {
	Endpoint  string
	Handshake int64
}

type seen struct {
	online   bool
	endpoint string
}

// Tracker turns successive status snapshots into events.
type Tracker struct {
	last   map[string]seen // by public key
	primed bool
}

// Observe compares a snapshot with the previous one. The first snapshot only sets the
// baseline, so a restart does not log every online peer as a new connection.
func (t *Tracker) Observe(now int64, peers map[string]Peer, status map[string]Status) []Event {
	if t.last == nil {
		t.last = map[string]seen{}
	}
	var out []Event
	for pub, p := range peers {
		st := status[pub]
		cur := seen{online: st.Handshake > 0 && now-st.Handshake < OnlineWindow, endpoint: st.Endpoint}
		prev, had := t.last[pub]
		t.last[pub] = cur
		if !t.primed {
			continue
		}
		ev := Event{At: now, Iface: p.Iface, NetworkID: p.NetworkID, PeerID: p.ID, Peer: p.Name, Endpoint: cur.endpoint}
		switch {
		case cur.online && (!had || !prev.online):
			ev.Kind, ev.At = Connected, min(now, st.Handshake)
		case !cur.online && had && prev.online:
			ev.Kind, ev.Endpoint = Disconnected, prev.endpoint
		// only a new host counts: NATs reassign the source port freely, and a peer whose port
		// alternates (two devices sharing one key behind one router) would fill the log
		case cur.online && prev.endpoint != "" && cur.endpoint != "" && hostOf(cur.endpoint) != hostOf(prev.endpoint):
			ev.Kind, ev.From = Roamed, prev.endpoint
		default:
			continue
		}
		out = append(out, ev)
	}
	for pub := range t.last {
		if _, ok := peers[pub]; !ok {
			delete(t.last, pub)
		}
	}
	t.primed = true
	return out
}

// ------------------------------------------------------------------ kernel messages

// ParseKernel reads one kernel log line from WireGuard's debug messages, for example
//
//	wireguard: wg0: Invalid handshake initiation from 203.0.113.7:51820
//	wireguard: wg0: Invalid MAC of handshake, dropping packet from [2001:db8::1]:4500
//	wireguard: wg0: Packet has unallowed src IP (10.8.0.9) from peer 3 (203.0.113.7:51820)
//
// It returns a Rejected event without a time, and false for any other line.
func ParseKernel(line string) (Event, bool) {
	line = strings.TrimSpace(line)
	if i := strings.Index(line, "wireguard: "); i >= 0 {
		line = line[i+len("wireguard: "):]
	}
	iface, rest, ok := strings.Cut(line, ": ")
	if !ok || iface == "" || strings.ContainsAny(iface, " \t") {
		return Event{}, false
	}
	ev := Event{Kind: Rejected, Iface: iface}
	for _, m := range []struct{ prefix, reason string }{
		{"Invalid handshake initiation from ", UnknownKey},
		{"Invalid handshake response from ", BadResponse},
		{"Invalid MAC of handshake, dropping packet from ", BadMAC},
	} {
		if ep, ok := strings.CutPrefix(rest, m.prefix); ok {
			ev.Reason, ev.Endpoint = m.reason, strings.TrimSpace(ep)
			return ev, ev.Endpoint != ""
		}
	}
	// Packet has unallowed src IP (10.8.0.9) from peer 3 (203.0.113.7:51820)
	if src, ok := strings.CutPrefix(rest, "Packet has unallowed src IP ("); ok {
		src, tail, ok := strings.Cut(src, ") from peer ")
		if !ok {
			return Event{}, false
		}
		_, ep, ok := strings.Cut(tail, " (")
		if !ok || !strings.HasSuffix(ep, ")") {
			return Event{}, false
		}
		ev.Reason, ev.From, ev.Endpoint = BadSource, src, strings.TrimSuffix(ep, ")")
		return ev, true
	}
	return Event{}, false
}
