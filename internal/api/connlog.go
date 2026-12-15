package api

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/9zigen/wireguard-vps/internal/connlog"
	"github.com/9zigen/wireguard-vps/internal/store"
)

// connPoll is how often the tracker compares WireGuard status snapshots.
const connPoll = 10 * time.Second

// RunConnLog fills the connection log until ctx ends: peer connections from WireGuard's
// status, and refused handshakes from the kernel log while that is turned on.
func (s *Server) RunConnLog(ctx context.Context) {
	if s.ConnLog == nil {
		return
	}
	go s.Sys.WatchKernel(ctx, s.kernelLine)
	var t connlog.Tracker
	tick := time.NewTicker(connPoll)
	defer tick.Stop()
	for {
		s.observeConnections(&t)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Server) observeConnections(t *connlog.Tracker) {
	st := s.Store.Snapshot()
	s.ConnLog.SetMax(st.ConnLogSize()) // follows a restored backup too
	peers := map[string]connlog.Peer{}
	for _, p := range st.Peers {
		if n := st.Network(p.NetworkID); n != nil {
			peers[p.PublicKey] = connlog.Peer{ID: p.ID, Name: p.Name, NetworkID: n.ID, Iface: n.Iface}
		}
	}
	dump, err := s.Sys.Dump()
	if err != nil {
		return // an empty status would read as every peer going quiet; try again next tick
	}
	status := map[string]connlog.Status{}
	for pub, ps := range dump {
		status[pub] = connlog.Status{Endpoint: ps.Endpoint, Handshake: ps.Handshake}
	}
	s.ConnLog.Add(t.Observe(time.Now().Unix(), peers, status)...)
	s.ConnLog.Flush()
}

// kernelLine records a refused handshake on one of our interfaces.
func (s *Server) kernelLine(line string) {
	ev, ok := connlog.ParseKernel(line)
	if !ok {
		return
	}
	st := s.Store.Snapshot()
	if !st.Settings.LogRefused {
		return
	}
	i := slices.IndexFunc(st.Networks, func(n store.Network) bool { return n.Iface == ev.Iface })
	if i < 0 {
		return // someone else's WireGuard interface
	}
	ev.At, ev.NetworkID = time.Now().Unix(), st.Networks[i].ID
	if ev.Reason == connlog.BadSource {
		// the kernel names the peer by an internal number: find it by its current endpoint
		for pub, ps := range s.Sys.Status() {
			if ps.Endpoint != ev.Endpoint || ps.Iface != ev.Iface {
				continue
			}
			if j := slices.IndexFunc(st.Peers, func(p store.Peer) bool { return p.PublicKey == pub }); j >= 0 {
				ev.PeerID, ev.Peer = st.Peers[j].ID, st.Peers[j].Name
			}
		}
	}
	s.ConnLog.Add(ev)
}

func (s *Server) connlogRoutes(mux *http.ServeMux) {
	view := func() map[string]any {
		events := []connlog.Event{}
		if s.ConnLog != nil {
			events = s.ConnLog.List()
		}
		st := s.Store.Snapshot()
		return map[string]any{"events": events, "log_refused": st.Settings.LogRefused, "limit": st.ConnLogSize(),
			"limit_min": store.ConnLogMin, "limit_max": store.ConnLogMax}
	}
	mux.HandleFunc("GET /api/connlog", s.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, view())
	}))
	mux.HandleFunc("PUT /api/connlog", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			LogRefused *bool `json:"log_refused"`
			Limit      *int  `json:"limit"`
		}
		if !decode(w, r, &in) {
			return
		}
		if err := s.Store.SetConnLog(in.LogRefused, in.Limit); err != nil {
			writeErr(w, err)
			return
		}
		if s.ConnLog != nil {
			s.ConnLog.SetMax(s.Store.Snapshot().ConnLogSize())
		}
		errs := []string{}
		if in.LogRefused != nil { // only this one changes the host
			errs = s.ApplyNow()
		}
		out := view()
		out["ok"], out["apply_errors"] = len(errs) == 0, errs
		writeJSON(w, 200, out)
	}))
	mux.HandleFunc("DELETE /api/connlog", s.auth(func(w http.ResponseWriter, r *http.Request) {
		if s.ConnLog != nil {
			s.ConnLog.Clear()
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	}))
}
