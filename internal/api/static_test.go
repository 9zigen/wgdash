package api

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestStaticFiles(t *testing.T) {
	script := strings.Repeat("console.log('wgdash');\n", 200)
	h := (&Server{Static: fstest.MapFS{
		"index.html":       {Data: []byte("<!doctype html>")},
		"assets/app-1.js":  {Data: []byte(script)},
		"assets/pic-1.png": {Data: []byte("png")},
	}}).spa()
	get := func(path string, header ...string) *http.Response {
		r := httptest.NewRequest(http.MethodGet, path, nil)
		for i := 0; i+1 < len(header); i += 2 {
			r.Header.Set(header[i], header[i+1])
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Result()
	}

	// twice: the second one comes from memory
	for range 2 {
		res := get("/assets/app-1.js", "Accept-Encoding", "gzip, deflate, br")
		if res.Header.Get("Content-Encoding") != "gzip" || !strings.Contains(res.Header.Get("Content-Type"), "javascript") {
			t.Fatalf("headers = %v", res.Header)
		}
		if !strings.Contains(res.Header.Get("Cache-Control"), "immutable") || res.Header.Get("Vary") != "Accept-Encoding" {
			t.Errorf("caching headers = %v", res.Header)
		}
		zr, err := gzip.NewReader(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		if b, err := io.ReadAll(zr); err != nil || string(b) != script {
			t.Errorf("unpacked %d bytes, want %d (%v)", len(b), len(script), err)
		}
	}
	for _, header := range [][]string{nil, {"Accept-Encoding", "gzip;q=0, br"}, {"Accept-Encoding", "gzip", "Range", "bytes=0-9"}} {
		if res := get("/assets/app-1.js", header...); res.Header.Get("Content-Encoding") != "" {
			t.Errorf("%v: compressed", header)
		}
	}
	if res := get("/assets/pic-1.png", "Accept-Encoding", "gzip"); res.Header.Get("Content-Encoding") != "" {
		t.Error("a picture is compressed already")
	}

	// a file from before an update is gone, while any other address belongs to the app
	if res := get("/assets/app-0.js"); res.StatusCode != http.StatusNotFound || strings.Contains(res.Header.Get("Cache-Control"), "immutable") {
		t.Errorf("missing asset: %d %v", res.StatusCode, res.Header)
	}
	if res := get("/peers"); res.StatusCode != http.StatusOK || !strings.Contains(res.Header.Get("Content-Type"), "text/html") {
		t.Errorf("client-side route: %d", res.StatusCode)
	}
}
