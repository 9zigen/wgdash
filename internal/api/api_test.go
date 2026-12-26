package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wgdash/wgdash/internal/store"
	"github.com/wgdash/wgdash/internal/system"
)

type client struct {
	t   *testing.T
	c   *http.Client
	url string
}

func (c *client) do(method, path, body string, csrf bool) (int, map[string]any, string) {
	req, _ := http.NewRequest(method, c.url+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if csrf {
		req.Header.Set("X-WGDash", "1")
	}
	res, err := c.c.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return res.StatusCode, m, string(raw)
}

func TestAPIFlow(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "s.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetPassword("correct horse"); err != nil {
		t.Fatal(err)
	}
	srv := New(st, system.New(t.TempDir(), true), nil, false)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	jar, _ := cookiejar.New(nil)
	c := &client{t: t, c: &http.Client{Jar: jar}, url: ts.URL}

	if code, _, _ := c.do("GET", "/api/state", "", false); code != 401 {
		t.Fatalf("unauthenticated state = %d", code)
	}
	if code, _, _ := c.do("POST", "/api/login", `{"password":"nope"}`, false); code != 401 {
		t.Fatalf("bad login = %d", code)
	}
	if code, _, _ := c.do("POST", "/api/login", `{"password":"correct horse"}`, false); code != 200 {
		t.Fatalf("login = %d", code)
	}
	code, state, raw := c.do("GET", "/api/state", "", false)
	if code != 200 || strings.Contains(raw, "private_key\"") || strings.Contains(raw, "admin_hash") || strings.Contains(raw, "secret") {
		t.Fatalf("state leaks secrets or failed: %d %s", code, raw)
	}
	nid := state["networks"].([]any)[0].(map[string]any)["id"].(string)

	if code, _, _ := c.do("POST", "/api/peers", `{"name":"x","network_id":"`+nid+`"}`, false); code != 403 {
		t.Fatalf("missing CSRF header = %d", code)
	}
	code, r, _ := c.do("POST", "/api/peers", `{"name":"phone","network_id":"`+nid+`"}`, true)
	if code != 200 || r["ok"] != true {
		t.Fatalf("create peer: %d %v", code, r)
	}
	pid := r["id"].(string)
	if _, _, conf := c.do("GET", "/api/peers/"+pid+"/config", "", false); !strings.Contains(conf, "[Interface]") {
		t.Fatalf("config = %s", conf)
	}
	if code, r, _ := c.do("POST", "/api/peers/"+pid+"/linux", `{"iface":"no spaces"}`, true); code != 400 || !strings.Contains(r["detail"].(string), "interface name") {
		t.Fatalf("linux script with a bad name: %d %v", code, r)
	}
	code, r, _ = c.do("POST", "/api/peers", `{"name":"bad","network_id":"`+nid+`","routing":"custom"}`, true)
	if code != 400 || !strings.Contains(r["detail"].(string), "custom") {
		t.Fatalf("validation: %d %v", code, r)
	}
	_, r, _ = c.do("POST", "/api/networks", `{"name":"home-exit","iface":"wg1","port":51821,"cidr":"10.9.0.0/24"}`, true)
	n2 := r["id"].(string)
	_, r, _ = c.do("POST", "/api/peers", `{"name":"homebox","network_id":"`+n2+`"}`, true)
	ex := r["id"].(string)
	if code, r, _ := c.do("PUT", "/api/networks/"+n2, `{"name":"home-exit","iface":"wg1","port":51821,"cidr":"10.9.0.0/24","egress":"peer","exit_peer_id":"`+ex+`"}`, true); code != 200 {
		t.Fatalf("set exit: %d %v", code, r)
	}
	if code, _, _ := c.do("PUT", "/api/links", `{"links":[["`+nid+`","`+n2+`"]]}`, true); code != 200 {
		t.Fatal("links")
	}
	if _, _, plan := c.do("GET", "/api/plan", "", false); !strings.Contains(plan, "lookup 51801") || !strings.Contains(plan, "redacted") {
		t.Fatalf("plan = %s", plan)
	}
	if code, _, _ := c.do("PATCH", "/api/peers/"+pid, `{"enabled":false}`, true); code != 200 {
		t.Fatal("disable")
	}
	if code, _, _ := c.do("DELETE", "/api/peers/"+ex, "", true); code != 400 {
		t.Fatal("deleting exit peer should fail")
	}
	if code, _, _ := c.do("DELETE", "/api/peers/"+pid, "", true); code != 200 {
		t.Fatal("delete")
	}
	if code, _, _ := c.do("DELETE", "/api/peers/nope", "", true); code != 404 {
		t.Fatal("404 expected")
	}
}
