package api

import (
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/9zigen/wireguard-vps/internal/connlog"
	"github.com/9zigen/wireguard-vps/internal/store"
	"github.com/9zigen/wireguard-vps/internal/system"
)

func TestConnLogAPI(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "s.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetPassword("correct horse"); err != nil {
		t.Fatal(err)
	}
	srv := New(st, system.New(t.TempDir(), true), nil, false)
	srv.ConnLog = connlog.Open("", 50)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	jar, _ := cookiejar.New(nil)
	c := &client{t: t, c: &http.Client{Jar: jar}, url: ts.URL}

	if code, _, _ := c.do("GET", "/api/connlog", "", false); code != 401 {
		t.Fatalf("unauthenticated connlog = %d", code)
	}
	if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
		t.Fatalf("login = %d", code)
	}
	n := st.Snapshot().Networks[0]
	refusal := "wireguard: " + n.Iface + ": Invalid handshake initiation from 203.0.113.7:51820"

	// off by default: kernel lines are ignored
	srv.kernelLine(refusal)
	code, r, _ := c.do("GET", "/api/connlog", "", false)
	if code != 200 || r["log_refused"] != false || len(r["events"].([]any)) != 0 {
		t.Fatalf("default: %d %v", code, r)
	}

	if code, r, _ = c.do("PUT", "/api/connlog", `{"log_refused":true}`, true); code != 200 || r["log_refused"] != true {
		t.Fatalf("turn on: %d %v", code, r)
	}
	srv.kernelLine(refusal)
	srv.kernelLine(refusal)
	srv.kernelLine("wireguard: wg-other: Invalid handshake initiation from 203.0.113.7:51820") // not ours
	_, r, _ = c.do("GET", "/api/connlog", "", false)
	events := r["events"].([]any)
	if len(events) != 1 {
		t.Fatalf("events: %v", events)
	}
	e := events[0].(map[string]any)
	if e["reason"] != connlog.UnknownKey || e["network_id"] != n.ID || e["count"] != float64(2) {
		t.Fatalf("event: %v", e)
	}

	// the size limit: 1000 by default, validated, and changing it leaves refusal logging alone
	if r["limit"] != float64(1000) {
		t.Fatalf("default limit: %v", r["limit"])
	}
	if code, _, _ := c.do("PUT", "/api/connlog", `{"limit":10}`, true); code != 400 {
		t.Fatalf("too small a limit = %d", code)
	}
	if code, r, _ = c.do("PUT", "/api/connlog", `{"limit":250}`, true); code != 200 || r["limit"] != float64(250) || r["log_refused"] != true {
		t.Fatalf("set limit: %d %v", code, r)
	}
	if srv.ConnLog.Max() != 250 {
		t.Fatalf("log max = %d", srv.ConnLog.Max())
	}

	if code, _, _ := c.do("DELETE", "/api/connlog", "", false); code != 403 {
		t.Fatalf("clear without CSRF header = %d", code)
	}
	if code, _, _ := c.do("DELETE", "/api/connlog", "", true); code != 200 {
		t.Fatalf("clear = %d", code)
	}
	if _, r, _ = c.do("GET", "/api/connlog", "", false); len(r["events"].([]any)) != 0 {
		t.Fatalf("after clear: %v", r)
	}
}
