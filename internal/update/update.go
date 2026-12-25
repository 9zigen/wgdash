// Package update checks GitHub for newer wgdash releases and installs them.
//
// The running service only *checks* (it cannot replace its own binary: the systemd unit
// mounts the system read-only). Installing is done by `wgdash update` or install.sh, as root.
package update

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	Repo = "9zigen/wgdash"

	DefaultAPI      = "https://api.github.com"
	DefaultDownload = "https://github.com/" + Repo + "/releases/download"

	checkEvery = 12 * time.Hour
	maxAsset   = 200 << 20
)

// Info is what the dashboard shows about updates.
type Info struct {
	Enabled   bool   `json:"enabled"`    // background checks are on
	Current   string `json:"current"`    // running version
	Latest    string `json:"latest"`     // newest release tag ("" until the first successful check)
	URL       string `json:"url"`        // release notes
	Available bool   `json:"available"`  // Latest is newer than Current
	CheckedAt int64  `json:"checked_at"` // unix time of the last attempt (0 = never)
	Error     string `json:"error"`      // why the last attempt failed

	Notes        string `json:"notes"`         // release notes of Latest (markdown), when it is newer
	CurrentNotes string `json:"current_notes"` // release notes of the running version (markdown)
}

// maxNotes bounds release notes taken from the network.
const maxNotes = 16 << 10

// Notes returns the section of a changelog (headings like "## v1.2.3") for a version, or "".
func Notes(changelog, version string) string {
	want, ok := parse(version)
	if !ok {
		return ""
	}
	var out []string
	in := false
	for _, line := range strings.Split(changelog, "\n") {
		if strings.HasPrefix(line, "## ") {
			in = false
			if f := strings.Fields(line); len(f) > 1 {
				v, ok := parse(f[1])
				in = ok && v == want
			}
			continue
		}
		if in {
			out = append(out, line)
		}
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// parse reads "v1.2.3" (also "1.2.3" and git-describe forms like "v1.2.3-4-gabc123-dirty").
func parse(v string) ([3]int, bool) {
	var out [3]int
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		v = v[:i]
	}
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// Newer reports whether latest is a newer release than current. Versions that are not
// releases (e.g. "dev" or a bare commit hash) never count as outdated.
func Newer(current, latest string) bool {
	c, ok1 := parse(current)
	l, ok2 := parse(latest)
	if !ok1 || !ok2 {
		return false
	}
	for i := range c {
		if l[i] != c[i] {
			return l[i] > c[i]
		}
	}
	return false
}

func get(ctx context.Context, client *http.Client, url string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "wgdash")
	req.Header.Set("Accept", "application/vnd.github+json, application/octet-stream")
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: %s", url, res.Status)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("%s: response too large", url)
	}
	return b, nil
}

// Release is a published release.
type Release struct {
	Tag   string
	URL   string // release page
	Notes string // release notes (markdown)
}

// Latest returns the newest published release.
func Latest(ctx context.Context, client *http.Client, api string) (Release, error) {
	b, err := get(ctx, client, api+"/repos/"+Repo+"/releases/latest", 1<<20)
	if err != nil {
		return Release{}, err
	}
	var r struct {
		Tag  string `json:"tag_name"`
		URL  string `json:"html_url"`
		Body string `json:"body"`
	}
	if err := json.Unmarshal(b, &r); err != nil || r.Tag == "" {
		return Release{}, errors.New("unexpected answer from the release API")
	}
	if !strings.HasPrefix(r.URL, "https://github.com/") {
		r.URL = "https://github.com/" + Repo + "/releases"
	}
	if len(r.Body) > maxNotes {
		r.Body = r.Body[:maxNotes]
	}
	return Release{Tag: r.Tag, URL: r.URL, Notes: strings.TrimSpace(strings.ReplaceAll(r.Body, "\r\n", "\n"))}, nil
}

// ------------------------------------------------------------------------ checker

// Checker looks for new releases in the background and remembers the answer.
type Checker struct {
	Current   string
	API       string
	Client    *http.Client
	Changelog string // the changelog compiled into this build, for CurrentNotes

	mu   sync.Mutex
	info Info
}

func NewChecker(current string) *Checker {
	return &Checker{Current: current, API: DefaultAPI, Client: &http.Client{Timeout: 20 * time.Second}}
}

// Info returns the result of the last check.
func (c *Checker) Info() Info {
	c.mu.Lock()
	defer c.mu.Unlock()
	i := c.info
	i.Enabled, i.Current = true, c.Current
	i.CurrentNotes = Notes(c.Changelog, c.Current)
	if !i.Available {
		i.Notes = ""
	}
	return i
}

// Check asks GitHub now. A failed check keeps the last known release.
func (c *Checker) Check(ctx context.Context) Info {
	rel, err := Latest(ctx, c.Client, c.API)
	c.mu.Lock()
	c.info.CheckedAt = time.Now().Unix()
	if err != nil {
		c.info.Error = err.Error()
	} else {
		c.info.Error = ""
		c.info.Latest, c.info.URL, c.info.Notes = rel.Tag, rel.URL, rel.Notes
		c.info.Available = Newer(c.Current, rel.Tag)
	}
	c.mu.Unlock()
	return c.Info()
}

// Run checks shortly after start and then twice a day, until ctx is done.
func (c *Checker) Run(ctx context.Context) {
	t := time.NewTimer(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			c.Check(ctx)
			t.Reset(checkEvery)
		}
	}
}

// ------------------------------------------------------------------------ install

// AssetName is the release tarball for an architecture.
func AssetName(arch string) string { return "wgdash-linux-" + arch + ".tar.gz" }

// Install downloads release tag from base (DefaultDownload), verifies it against the release's
// SHA256SUMS and atomically replaces the binary at exe.
func Install(ctx context.Context, client *http.Client, base, tag, exe string) error {
	asset := AssetName(runtime.GOARCH)
	dir := base + "/" + tag + "/"
	sums, err := get(ctx, client, dir+"SHA256SUMS", 1<<20)
	if err != nil {
		return err
	}
	want := ""
	for _, line := range strings.Split(string(sums), "\n") {
		if f := strings.Fields(line); len(f) == 2 && strings.TrimPrefix(f[1], "*") == asset {
			want = strings.ToLower(f[0])
		}
	}
	if want == "" {
		return fmt.Errorf("release %s has no checksum for %s", tag, asset)
	}
	tgz, err := get(ctx, client, dir+asset, maxAsset)
	if err != nil {
		return err
	}
	if sum := sha256.Sum256(tgz); hex.EncodeToString(sum[:]) != want {
		return fmt.Errorf("%s: checksum mismatch – download corrupted or tampered with", asset)
	}
	bin, err := extractBinary(tgz)
	if err != nil {
		return err
	}
	tmp := exe + ".new"
	if err := os.WriteFile(tmp, bin, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil { // WriteFile keeps the mode of an existing file
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

func extractBinary(tgz []byte) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(tgz))
	if err != nil {
		return nil, err
	}
	tr := tar.NewReader(zr)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil, errors.New("release archive does not contain the wgdash binary")
		}
		if err != nil {
			return nil, err
		}
		if h.Typeflag != tar.TypeReg || path.Base(h.Name) != "wgdash" {
			continue
		}
		b, err := io.ReadAll(io.LimitReader(tr, maxAsset+1))
		if err != nil {
			return nil, err
		}
		if len(b) == 0 || len(b) > maxAsset {
			return nil, errors.New("release archive: bad wgdash binary")
		}
		return b, nil
	}
}
