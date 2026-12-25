package api

import (
	"bytes"
	"compress/gzip"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
)

// spa serves the built frontend, falling back to index.html for client-side routes.
func (s *Server) spa() http.Handler {
	if s.Static == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "frontend not built – run `make web`", http.StatusNotFound)
		})
	}
	files := http.FileServerFS(s.Static)
	zipped := &zippedFiles{fsys: s.Static}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		asset := strings.HasPrefix(name, "assets/")
		if name != "" {
			if st, err := fs.Stat(s.Static, name); err == nil && !st.IsDir() {
				if asset {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
					if zipped.serve(w, r, name) {
						return
					}
				}
				files.ServeHTTP(w, r)
				return
			}
		}
		w.Header().Set("Cache-Control", "no-cache")
		if asset {
			// A tab from before an update asks for files that are gone. It has to hear that, instead
			// of getting a page where it expects a script.
			http.NotFound(w, r)
			return
		}
		http.ServeFileFS(w, r, s.Static, "index.html")
	})
}

// zippedFiles compresses scripts and styles the first time someone asks for them, and keeps the
// result. Their names change with their content, so it never goes stale.
type zippedFiles struct {
	fsys fs.FS
	done sync.Map // name -> []byte
}

// serve reports whether it answered the request. It leaves out what gains nothing from it, and
// clients that can't read it.
func (z *zippedFiles) serve(w http.ResponseWriter, r *http.Request, name string) bool {
	ext := path.Ext(name)
	if ext != ".js" && ext != ".css" && ext != ".svg" {
		return false
	}
	w.Header().Add("Vary", "Accept-Encoding")
	if !acceptsGzip(r.Header.Get("Accept-Encoding")) || r.Header.Get("Range") != "" ||
		(r.Method != http.MethodGet && r.Method != http.MethodHead) {
		return false
	}
	body, ok := z.done.Load(name)
	if !ok {
		raw, err := fs.ReadFile(z.fsys, name)
		if err != nil {
			return false
		}
		var b bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&b, gzip.BestCompression)
		if _, err := zw.Write(raw); err != nil {
			return false
		}
		if err := zw.Close(); err != nil {
			return false
		}
		body, _ = z.done.LoadOrStore(name, b.Bytes())
	}
	data := body.([]byte)
	w.Header().Set("Content-Type", mime.TypeByExtension(ext))
	w.Header().Set("Content-Encoding", "gzip")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	if r.Method == http.MethodGet {
		_, _ = w.Write(data)
	}
	return true
}

func acceptsGzip(header string) bool {
	for _, part := range strings.Split(header, ",") {
		coding, q, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(coding), "gzip") {
			continue
		}
		weight, err := strconv.ParseFloat(strings.TrimPrefix(strings.ReplaceAll(q, " ", ""), "q="), 64)
		return q == "" || (err == nil && weight > 0)
	}
	return false
}
