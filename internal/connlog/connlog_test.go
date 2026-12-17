package connlog

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestParseKernel(t *testing.T) {
	cases := []struct {
		line           string
		ok             bool
		iface, reason  string
		endpoint, from string
	}{
		{"wireguard: wg0: Invalid handshake initiation from 203.0.113.7:51820", true, "wg0", UnknownKey, "203.0.113.7:51820", ""},
		{"wireguard: wg-home: Invalid MAC of handshake, dropping packet from [2001:db8::1]:4500", true, "wg-home", BadMAC, "[2001:db8::1]:4500", ""},
		{"wireguard: wg0: Invalid handshake response from 198.51.100.2:1234", true, "wg0", BadResponse, "198.51.100.2:1234", ""},
		{"wireguard: wg0: Packet has unallowed src IP (10.8.0.9) from peer 3 (203.0.113.7:51820)", true, "wg0", BadSource, "203.0.113.7:51820", "10.8.0.9"},
		// the journal may keep a syslog-style prefix
		{"kernel: wireguard: wg0: Invalid handshake initiation from 203.0.113.7:1", true, "wg0", UnknownKey, "203.0.113.7:1", ""},
		{"wireguard: wg0: Receiving keepalive packet from peer 1 (203.0.113.7:51820)", false, "", "", "", ""},
		{"wireguard: WireGuard 1.0.0 loaded. See www.wireguard.com for information.", false, "", "", "", ""},
		{"eth0: link up", false, "", "", "", ""},
		{"wireguard: wg0: Packet has unallowed src IP (10.8.0.9) from peer 3", false, "", "", "", ""},
	}
	for _, c := range cases {
		ev, ok := ParseKernel(c.line)
		if ok != c.ok {
			t.Errorf("%q: ok = %v, want %v", c.line, ok, c.ok)
			continue
		}
		if !ok {
			continue
		}
		if ev.Kind != Rejected || ev.Iface != c.iface || ev.Reason != c.reason || ev.Endpoint != c.endpoint || ev.From != c.from {
			t.Errorf("%q: got %+v", c.line, ev)
		}
	}
}

func TestTracker(t *testing.T) {
	peers := map[string]Peer{"K1": {ID: "p1", Name: "laptop", NetworkID: "n1", Iface: "wg0"}}
	var tr Tracker
	// already online when wgdash starts: baseline only, no event
	if ev := tr.Observe(1000, peers, map[string]Status{"K1": {"1.1.1.1:5", 990}}); len(ev) != 0 {
		t.Fatalf("first snapshot logged %v", ev)
	}
	// moved to a new address
	ev := tr.Observe(1010, peers, map[string]Status{"K1": {"2.2.2.2:7", 1005}})
	if len(ev) != 1 || ev[0].Kind != Roamed || ev[0].From != "1.1.1.1:5" || ev[0].Endpoint != "2.2.2.2:7" || ev[0].Peer != "laptop" {
		t.Fatalf("roam: %+v", ev)
	}
	// the same host from another port (NAT rebinding) is not a move
	if ev = tr.Observe(1015, peers, map[string]Status{"K1": {"2.2.2.2:9", 1012}}); len(ev) != 0 {
		t.Fatalf("port change logged %v", ev)
	}
	// quiet for longer than the online window
	ev = tr.Observe(1005+OnlineWindow, peers, map[string]Status{"K1": {"2.2.2.2:7", 1005}})
	if len(ev) != 1 || ev[0].Kind != Disconnected || ev[0].Endpoint != "2.2.2.2:9" {
		t.Fatalf("disconnect: %+v", ev)
	}
	// nothing new while it stays offline
	if ev = tr.Observe(1400, peers, map[string]Status{"K1": {"2.2.2.2:7", 1005}}); len(ev) != 0 {
		t.Fatalf("still offline logged %v", ev)
	}
	// back: the event carries the handshake time
	ev = tr.Observe(1500, peers, map[string]Status{"K1": {"3.3.3.3:9", 1495}})
	if len(ev) != 1 || ev[0].Kind != Connected || ev[0].At != 1495 || ev[0].Endpoint != "3.3.3.3:9" {
		t.Fatalf("connect: %+v", ev)
	}
	// a peer added later that is already online counts as connected
	peers["K2"] = Peer{ID: "p2", Name: "phone", Iface: "wg0"}
	ev = tr.Observe(1510, peers, map[string]Status{"K1": {"3.3.3.3:9", 1495}, "K2": {"4.4.4.4:1", 1508}})
	if len(ev) != 1 || ev[0].PeerID != "p2" || ev[0].Kind != Connected {
		t.Fatalf("new peer: %+v", ev)
	}
	// a peer that never connected stays silent, and a deleted one is forgotten
	delete(peers, "K1")
	peers["K3"] = Peer{ID: "p3", Iface: "wg0"}
	if ev = tr.Observe(1520, peers, map[string]Status{"K2": {"4.4.4.4:1", 1508}}); len(ev) != 0 {
		t.Fatalf("got %v", ev)
	}
	if _, ok := tr.last["K1"]; ok {
		t.Fatal("deleted peer still tracked")
	}
}

func TestLogFoldsRefusalsAndPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "connections.json")
	l := Open(path, 5)
	scan := Event{Kind: Rejected, Reason: BadMAC, Iface: "wg0", Endpoint: "203.0.113.7:1000"}
	for i := range 3 {
		e := scan
		e.At = int64(100 + i)
		e.Endpoint = "203.0.113.7:" + string(rune('1'+i)) // a scanner changes source ports
		l.Add(e)
	}
	l.Add(Event{At: 104, Kind: Connected, Iface: "wg0", PeerID: "p1"})
	got := l.List()
	if len(got) != 2 || got[1].Count != 3 || got[1].At != 102 || got[0].Kind != Connected {
		t.Fatalf("fold: %+v", got)
	}
	// a repeat moves the folded line to the top
	scan.At = 105
	l.Add(scan)
	if got = l.List(); got[0].Kind != Rejected || got[0].Count != 4 {
		t.Fatalf("refold: %+v", got)
	}
	// a different reason, or the same one much later, is a new line
	l.Add(Event{At: 106, Kind: Rejected, Reason: UnknownKey, Iface: "wg0", Endpoint: "203.0.113.7:1"})
	l.Add(Event{At: 105 + foldWindow + 1, Kind: Rejected, Reason: BadMAC, Iface: "wg0", Endpoint: "203.0.113.7:1"})
	if got = l.List(); len(got) != 4 || got[0].Count != 1 {
		t.Fatalf("separate lines: %+v", got)
	}
	// bounded, and kept across restarts
	for i := range 5 {
		l.Add(Event{At: int64(10000 + i), Kind: Connected, PeerID: "p"})
	}
	l.Flush()
	again := Open(path, 5).List()
	if len(again) != 5 || again[0].At != 10004 {
		t.Fatalf("reloaded: %+v", again)
	}
	l.Clear()
	if len(Open(path, 5).List()) != 0 {
		t.Fatal("clear did not persist")
	}
}

func TestLogOverwritesOldestAndResizes(t *testing.T) {
	l := Open("", 3)
	for i := range 5 {
		l.Add(Event{At: int64(i), Kind: Connected, PeerID: "p"})
	}
	if got := l.List(); len(got) != 3 || got[0].At != 4 || got[2].At != 2 {
		t.Fatalf("full log: %+v", got)
	}
	l.SetMax(2) // shrinking drops the oldest at once
	if got := l.List(); len(got) != 2 || got[1].At != 3 {
		t.Fatalf("shrunk: %+v", got)
	}
	l.SetMax(10) // growing keeps everything and makes room
	for i := 5; i < 9; i++ {
		l.Add(Event{At: int64(i), Kind: Connected, PeerID: "p"})
	}
	if got := l.List(); len(got) != 6 || l.Max() != 10 {
		t.Fatalf("grown: %d events, max %d", len(got), l.Max())
	}
}

func TestOpenDropsPortOnlyMoves(t *testing.T) {
	path := filepath.Join(t.TempDir(), "log.json")
	old := []Event{
		{At: 1, Kind: Roamed, Peer: "a", From: "1.1.1.1:5", Endpoint: "1.1.1.1:6", Count: 1},
		{At: 2, Kind: Roamed, Peer: "a", From: "1.1.1.1:6", Endpoint: "2.2.2.2:6", Count: 1},
	}
	b, _ := json.Marshal(old)
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	l := Open(path, 100)
	if got := l.List(); len(got) != 1 || got[0].Endpoint != "2.2.2.2:6" {
		t.Fatalf("kept %+v", got)
	}
}

func TestFoldKeepsFirst(t *testing.T) {
	l := Open("", 100)
	for _, at := range []int64{100, 105, 110} {
		l.Add(Event{At: at, Kind: Rejected, Reason: BadMAC, Iface: "wg0", Endpoint: "198.51.100.9:4000"})
	}
	got := l.List()
	if len(got) != 1 || got[0].Count != 3 || got[0].First != 100 || got[0].At != 110 {
		t.Fatalf("got %+v", got)
	}
}

func TestLastSeen(t *testing.T) {
	l := Open("", 100)
	l.Add(
		Event{At: 10, Kind: Connected, PeerID: "a"},
		Event{At: 20, Kind: Disconnected, PeerID: "a"},
		Event{At: 30, Kind: Rejected, Reason: BadSource, PeerID: "b", From: "192.168.1.2", Endpoint: "1.2.3.4:5"},
		Event{At: 40, Kind: Rejected, Reason: UnknownKey, Endpoint: "1.2.3.4:6"},
	)
	got := l.LastSeen()
	if len(got) != 2 || got["a"] != 20 || got["b"] != 30 {
		t.Fatalf("LastSeen = %v, want a:20 b:30", got)
	}
}
