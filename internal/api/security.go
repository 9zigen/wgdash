package api

// Dashboard access control: who may connect (allowlist, proxy-aware client address), how they
// sign in (password, two-factor codes, recovery codes, passkeys) and a record of sign-ins.

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"time"

	"github.com/9zigen/wgdash/internal/auth"
	"github.com/9zigen/wgdash/internal/store"
)

const (
	maxAttempts   = 10
	attemptWindow = 5 * time.Minute
	challengeTTL  = 5 * time.Minute
	maxChallenges = 500
	maxSignIns    = 100
	totpSetupTTL  = 15 * time.Minute
	recoveryCodes = 8
)

// ------------------------------------------------------------------ client address

// clientAddr is the address the request really came from. Behind a reverse proxy listed in
// TrustedProxies that is the right-most X-Forwarded-For entry the proxy did not add itself.
// unknownProxy is true when a local proxy is evidently in front of us but was not declared,
// so the real client address cannot be known.
func (s *Server) clientAddr(r *http.Request) (ip netip.Addr, unknownProxy bool) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip, _ = netip.ParseAddr(host)
	ip = ip.Unmap().WithZone("")
	xff := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	if !s.trusted(ip) {
		return ip, len(s.TrustedProxies) == 0 && ip.IsLoopback() && (xff != "" || r.Header.Get("Forwarded") != "")
	}
	parts := strings.Split(xff, ",")
	for i := len(parts) - 1; i >= 0; i-- {
		a, err := netip.ParseAddr(strings.TrimSpace(parts[i]))
		if err != nil {
			break
		}
		a = a.Unmap().WithZone("")
		if !s.trusted(a) {
			return a, false
		}
	}
	return ip, false
}

func (s *Server) trusted(ip netip.Addr) bool {
	for _, p := range s.TrustedProxies {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

func (s *Server) clientIP(r *http.Request) string {
	ip, _ := s.clientAddr(r)
	if !ip.IsValid() {
		return r.RemoteAddr
	}
	return ip.String()
}

func allowedBy(list []string, ip netip.Addr) bool {
	if len(list) == 0 || ip.IsLoopback() {
		return true
	}
	for _, c := range list {
		if p, err := netip.ParsePrefix(c); err == nil && p.Contains(ip) {
			return true
		}
	}
	return false
}

// guard enforces the access allowlist on every request, before any handler runs.
func (s *Server) guard(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		allow := s.Store.Snapshot().Settings.AccessAllow
		if len(allow) > 0 {
			ip, unknownProxy := s.clientAddr(r)
			switch {
			case unknownProxy:
				http.Error(w, "wgdash: an access allowlist is set, but requests arrive through a reverse proxy that is "+
					"not declared. Set WGDASH_TRUSTED_PROXIES (e.g. 127.0.0.1) so the real client address is known.",
					http.StatusForbidden)
				return
			case !allowedBy(allow, ip):
				http.Error(w, "wgdash: access from "+ip.String()+" is not allowed", http.StatusForbidden)
				return
			}
		}
		h.ServeHTTP(w, r)
	})
}

// ------------------------------------------------------------------ attempts and sign-in log

// attempt records a sign-in attempt for ip and reports whether it may proceed.
func (s *Server) attempt(ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for k, v := range s.fails { // forget addresses that stopped trying
		if len(v) == 0 || now.Sub(v[len(v)-1]) > attemptWindow {
			delete(s.fails, k)
		}
	}
	var recent []time.Time
	for _, t := range s.fails[ip] {
		if now.Sub(t) < attemptWindow {
			recent = append(recent, t)
		}
	}
	if len(recent) >= maxAttempts {
		s.fails[ip] = recent
		return false
	}
	// counted before it is checked, so parallel requests cannot outrun the limit
	s.fails[ip] = append(recent, now)
	return true
}

func (s *Server) clearAttempts(ip string) {
	s.mu.Lock()
	delete(s.fails, ip)
	s.mu.Unlock()
}

// passwordOK verifies the admin password; at most a few verifications run at once because
// each scrypt run needs about 32 MB.
func (s *Server) passwordOK(r *http.Request, pw string) bool {
	select {
	case s.verify <- struct{}{}:
	case <-r.Context().Done():
		return false
	}
	defer func() { <-s.verify }()
	return store.VerifyPassword(pw, s.Store.Snapshot().Settings.AdminHash)
}

// SignIn is one line of the sign-in history shown under Security.
type SignIn struct {
	At     int64  `json:"at"`
	IP     string `json:"ip"`
	Method string `json:"method"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
	Count  int    `json:"count"` // identical consecutive failures are folded into one line
}

// LoadSignIns reads the history kept from earlier runs.
func (s *Server) LoadSignIns() {
	b, err := os.ReadFile(s.SignInLogPath)
	if err != nil {
		return
	}
	s.mu.Lock()
	_ = json.Unmarshal(b, &s.signins)
	s.mu.Unlock()
}

func (s *Server) logSignIn(r *http.Request, method string, ok bool, detail string) {
	e := SignIn{At: time.Now().Unix(), IP: s.clientIP(r), Method: method, OK: ok, Detail: detail, Count: 1}
	s.mu.Lock()
	defer s.mu.Unlock()
	if n := len(s.signins); n > 0 && !ok {
		if l := &s.signins[n-1]; !l.OK && l.IP == e.IP && l.Method == e.Method && l.Detail == e.Detail {
			l.Count++
			l.At = e.At
			s.saveSignIns()
			return
		}
	}
	s.signins = append(s.signins, e)
	if len(s.signins) > maxSignIns {
		s.signins = s.signins[len(s.signins)-maxSignIns:]
	}
	s.saveSignIns()
}

func (s *Server) saveSignIns() { // caller holds s.mu
	if s.SignInLogPath == "" {
		return
	}
	b, err := json.Marshal(s.signins)
	if err != nil {
		return
	}
	tmp := s.SignInLogPath + ".tmp"
	if os.WriteFile(tmp, b, 0o600) == nil {
		_ = os.Rename(tmp, s.SignInLogPath)
	}
}

// ------------------------------------------------------------------ challenges

func (s *Server) newChallenge(kind string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for k, c := range s.challenges {
		if now.After(c.exp) {
			delete(s.challenges, k)
		}
	}
	if len(s.challenges) >= maxChallenges {
		return "", false
	}
	ch := auth.NewChallenge()
	s.challenges[ch] = challenge{kind: kind, exp: now.Add(challengeTTL)}
	return ch, true
}

// takeChallenge consumes a challenge: each one is good for a single response.
func (s *Server) takeChallenge(ch, kind string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.challenges[ch]
	delete(s.challenges, ch)
	return ok && c.kind == kind && time.Now().Before(c.exp)
}

type challenge struct {
	kind string
	exp  time.Time
}

// ------------------------------------------------------------------ sign-in

var errBadCode = errors.New("bad code")

func deny(w http.ResponseWriter, code int, detail string, extra map[string]any) {
	out := map[string]any{"detail": detail}
	for k, v := range extra {
		out[k] = v
	}
	writeJSON(w, code, out)
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password string `json:"password"`
		Code     string `json:"code"`
	}
	if !decode(w, r, &body) {
		return
	}
	ip := s.clientIP(r)
	if !s.attempt(ip) {
		deny(w, 429, "Too many attempts. Try again in a few minutes.", nil)
		return
	}
	a := s.Store.Snapshot().Settings.Auth
	if a.PasswordLoginDisabled {
		s.logSignIn(r, "password", false, "password sign-in is turned off")
		deny(w, 403, "Password sign-in is turned off. Use a passkey.", nil)
		return
	}
	if !s.passwordOK(r, body.Password) {
		s.logSignIn(r, "password", false, "wrong password")
		time.Sleep(time.Second)
		deny(w, 401, "Wrong password.", nil)
		return
	}
	method := "password"
	if a.TOTPSecret != "" {
		if strings.TrimSpace(body.Code) == "" {
			deny(w, 401, "Enter the 6-digit code from your authenticator app.", map[string]any{"need_code": true})
			return
		}
		err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			if auth.LooksLikeRecovery(body.Code) {
				h := auth.HashRecovery(body.Code)
				for i, x := range a.RecoveryHashes {
					if x == h {
						a.RecoveryHashes = append(a.RecoveryHashes[:i:i], a.RecoveryHashes[i+1:]...)
						method = "password + recovery code"
						return nil
					}
				}
				return errBadCode
			}
			step, ok := auth.VerifyTOTP(a.TOTPSecret, body.Code, time.Now(), a.TOTPLast)
			if !ok {
				return errBadCode
			}
			a.TOTPLast, method = step, "password + code"
			return nil
		})
		if err != nil {
			s.logSignIn(r, "password + code", false, "wrong code")
			time.Sleep(time.Second)
			deny(w, 401, "That code is not valid. Codes change every 30 seconds and work once.", map[string]any{"need_code": true})
			return
		}
	}
	s.clearAttempts(ip)
	s.setSession(w, r)
	s.logSignIn(r, method, true, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// passkeysFor returns the passkeys usable on the host this request came to.
func passkeysFor(a store.AuthSettings, rp string) []store.Passkey {
	var out []store.Passkey
	for _, p := range a.Passkeys {
		if p.RPID == rp {
			out = append(out, p)
		}
	}
	return out
}

func (s *Server) loginMethods(w http.ResponseWriter, r *http.Request) {
	a := s.Store.Snapshot().Settings.Auth
	rp, _ := auth.RPID(r.Host)
	writeJSON(w, 200, map[string]bool{"password": !a.PasswordLoginDisabled, "passkey": rp != "" && len(passkeysFor(a, rp)) > 0})
}

func (s *Server) passkeyLoginOptions(w http.ResponseWriter, r *http.Request) {
	rp, err := auth.RPID(r.Host)
	if err != nil {
		deny(w, 400, err.Error(), nil)
		return
	}
	keys := passkeysFor(s.Store.Snapshot().Settings.Auth, rp)
	if len(keys) == 0 {
		deny(w, 404, "No passkey is registered for "+rp+".", nil)
		return
	}
	ch, ok := s.newChallenge("login")
	if !ok {
		deny(w, 429, "Too many sign-in attempts in progress. Try again in a few minutes.", nil)
		return
	}
	ids := []string{}
	for _, k := range keys {
		ids = append(ids, k.ID)
	}
	writeJSON(w, 200, map[string]any{"challenge": ch, "rp_id": rp, "credential_ids": ids})
}

func (s *Server) passkeyLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Challenge         string `json:"challenge"`
		ID                string `json:"id"`
		ClientData        string `json:"client_data"`
		AuthenticatorData string `json:"authenticator_data"`
		Signature         string `json:"signature"`
	}
	if !decode(w, r, &body) {
		return
	}
	ip := s.clientIP(r)
	if !s.attempt(ip) {
		deny(w, 429, "Too many attempts. Try again in a few minutes.", nil)
		return
	}
	fail := func(why string) {
		s.logSignIn(r, "passkey", false, why)
		deny(w, 401, "That passkey was not accepted: "+why+".", nil)
	}
	rp, err := auth.RPID(r.Host)
	if err != nil {
		deny(w, 400, err.Error(), nil)
		return
	}
	if !s.takeChallenge(body.Challenge, "login") {
		fail("the sign-in request expired, try again")
		return
	}
	cd, e1 := auth.UnB64(body.ClientData)
	ad, e2 := auth.UnB64(body.AuthenticatorData)
	sig, e3 := auth.UnB64(body.Signature)
	if e1 != nil || e2 != nil || e3 != nil {
		fail("malformed response")
		return
	}
	var name string
	err = s.Store.UpdateAuth(func(a *store.AuthSettings) error {
		for i := range a.Passkeys {
			p := &a.Passkeys[i]
			if p.ID != body.ID || p.RPID != rp {
				continue
			}
			n, err := auth.VerifyAssertion(auth.Credential{ID: p.ID, PublicKey: p.PublicKey, SignCount: p.SignCount},
				cd, ad, sig, body.Challenge, r.Host, rp)
			if err != nil {
				return err
			}
			p.SignCount, p.LastUsed, name = n, time.Now().Unix(), p.Name
			return nil
		}
		return errors.New("unknown passkey")
	})
	if err != nil {
		fail(err.Error())
		return
	}
	s.clearAttempts(ip)
	s.setSession(w, r)
	s.logSignIn(r, "passkey", true, name)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ------------------------------------------------------------------ security settings

type PasskeyView struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	RPID     string `json:"rp_id"`
	Created  int64  `json:"created"`
	LastUsed int64  `json:"last_used"`
	Usable   bool   `json:"usable"` // works on the host this page was opened on
}

type SecurityView struct {
	TOTPEnabled   bool          `json:"totp_enabled"`
	RecoveryLeft  int           `json:"recovery_left"`
	Passkeys      []PasskeyView `json:"passkeys"`
	PasskeyHost   string        `json:"passkey_host"`  // hostname new passkeys would be bound to
	PasskeyError  string        `json:"passkey_error"` // why passkeys cannot be used on this address
	PasswordLogin bool          `json:"password_login"`
	SignIns       []SignIn      `json:"signins"` // newest first
	ClientIP      string        `json:"client_ip"`
	ViaProxy      bool          `json:"via_proxy"` // client address taken from a trusted proxy
	TLS           string        `json:"tls"`       // "", "self" or "auto"
	Secure        bool          `json:"secure"`    // this request arrived over HTTPS
}

func (s *Server) securityView(r *http.Request) SecurityView {
	a := s.Store.Snapshot().Settings.Auth
	v := SecurityView{TOTPEnabled: a.TOTPSecret != "", RecoveryLeft: len(a.RecoveryHashes), Passkeys: []PasskeyView{},
		PasswordLogin: !a.PasswordLoginDisabled, SignIns: []SignIn{}, ClientIP: s.clientIP(r), TLS: s.TLSMode,
		Secure: r.TLS != nil, ViaProxy: len(s.TrustedProxies) > 0}
	rp, err := auth.RPID(r.Host)
	if err != nil {
		v.PasskeyError = err.Error()
	}
	v.PasskeyHost = rp
	for _, p := range a.Passkeys {
		v.Passkeys = append(v.Passkeys, PasskeyView{ID: p.ID, Name: p.Name, RPID: p.RPID, Created: p.Created,
			LastUsed: p.LastUsed, Usable: p.RPID == rp})
	}
	s.mu.Lock()
	for i := len(s.signins) - 1; i >= 0; i-- {
		v.SignIns = append(v.SignIns, s.signins[i])
	}
	s.mu.Unlock()
	return v
}

// reauth asks for the current password again before a change that would let someone who
// borrowed an open session keep access (adding a passkey, turning two-factor off, ...).
func (s *Server) reauth(w http.ResponseWriter, r *http.Request, password string) bool {
	ip := s.clientIP(r)
	if !s.attempt(ip) {
		deny(w, 429, "Too many attempts. Try again in a few minutes.", nil)
		return false
	}
	if !s.passwordOK(r, password) {
		time.Sleep(time.Second)
		deny(w, 401, "The current password is wrong.", nil)
		return false
	}
	s.clearAttempts(ip)
	return true
}

func (s *Server) securityRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/login/methods", s.loginMethods)
	mux.HandleFunc("POST /api/login/passkey/options", s.passkeyLoginOptions)
	mux.HandleFunc("POST /api/login/passkey", s.passkeyLogin)

	mux.HandleFunc("GET /api/security", s.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, s.securityView(r))
	}))

	// two-factor codes
	mux.HandleFunc("POST /api/2fa/setup", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		st := s.Store.Snapshot()
		if st.Settings.Auth.TOTPSecret != "" {
			deny(w, 400, "Two-factor codes are already on.", nil)
			return
		}
		secret := auth.NewTOTPSecret()
		s.mu.Lock()
		s.pendingTOTP, s.pendingTOTPAt = secret, time.Now()
		s.mu.Unlock()
		account := st.Settings.Endpoint
		if account == "" {
			account = "admin"
		}
		writeJSON(w, 200, map[string]string{"secret": secret, "uri": auth.TOTPURI(secret, "wgdash", account)})
	}))
	mux.HandleFunc("POST /api/2fa/enable", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Code string `json:"code"`
		}
		if !decode(w, r, &in) {
			return
		}
		s.mu.Lock()
		secret, at := s.pendingTOTP, s.pendingTOTPAt
		s.mu.Unlock()
		if secret == "" || time.Since(at) > totpSetupTTL {
			deny(w, 400, "The setup expired. Start again.", nil)
			return
		}
		step, ok := auth.VerifyTOTP(secret, in.Code, time.Now(), 0)
		if !ok {
			deny(w, 400, "That code does not match. Check the clock on your phone and try the next code.", nil)
			return
		}
		plain, hashes := auth.NewRecoveryCodes(recoveryCodes)
		if err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			a.TOTPSecret, a.TOTPLast, a.RecoveryHashes = secret, step, hashes
			return nil
		}); err != nil {
			writeErr(w, err)
			return
		}
		s.mu.Lock()
		s.pendingTOTP = ""
		s.mu.Unlock()
		writeJSON(w, 200, map[string]any{"ok": true, "recovery_codes": plain})
	}))
	mux.HandleFunc("POST /api/2fa/disable", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		if err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			a.TOTPSecret, a.TOTPLast, a.RecoveryHashes = "", 0, nil
			return nil
		}); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /api/2fa/recovery", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		plain, hashes := auth.NewRecoveryCodes(recoveryCodes)
		if err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			if a.TOTPSecret == "" {
				return &store.ValidationError{Msg: "Two-factor codes are not on."}
			}
			a.RecoveryHashes = hashes
			return nil
		}); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "recovery_codes": plain})
	}))

	// passkeys
	mux.HandleFunc("POST /api/passkeys/options", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
		}
		if !decode(w, r, &in) {
			return
		}
		rp, err := auth.RPID(r.Host)
		if err != nil {
			deny(w, 400, err.Error(), nil)
			return
		}
		if !s.reauth(w, r, in.Password) {
			return
		}
		ch, ok := s.newChallenge("register")
		if !ok {
			deny(w, 429, "Too many requests in progress. Try again in a few minutes.", nil)
			return
		}
		exclude := []string{}
		for _, k := range passkeysFor(s.Store.Snapshot().Settings.Auth, rp) {
			exclude = append(exclude, k.ID)
		}
		writeJSON(w, 200, map[string]any{"challenge": ch, "rp_id": rp, "rp_name": "wgdash",
			"user_id": auth.B64([]byte("wgdash-admin")), "user_name": "admin", "exclude": exclude})
	}))
	mux.HandleFunc("POST /api/passkeys", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Name        string `json:"name"`
			Challenge   string `json:"challenge"`
			ClientData  string `json:"client_data"`
			Attestation string `json:"attestation"`
		}
		if !decode(w, r, &in) {
			return
		}
		rp, err := auth.RPID(r.Host)
		if err != nil {
			deny(w, 400, err.Error(), nil)
			return
		}
		if !s.takeChallenge(in.Challenge, "register") {
			deny(w, 400, "The request expired. Try adding the passkey again.", nil)
			return
		}
		cd, e1 := auth.UnB64(in.ClientData)
		att, e2 := auth.UnB64(in.Attestation)
		if e1 != nil || e2 != nil {
			deny(w, 400, "Malformed passkey response.", nil)
			return
		}
		cred, err := auth.VerifyRegistration(cd, att, in.Challenge, r.Host, rp)
		if err != nil {
			deny(w, 400, "The passkey could not be added: "+err.Error()+".", nil)
			return
		}
		name := strings.TrimSpace(in.Name)
		if name == "" {
			name = "Passkey"
		}
		now := time.Now().Unix()
		if err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			for _, p := range a.Passkeys {
				if p.ID == cred.ID {
					return &store.ValidationError{Msg: "This passkey is already registered."}
				}
			}
			if len(a.Passkeys) >= 20 {
				return &store.ValidationError{Msg: "Too many passkeys. Remove one first."}
			}
			a.Passkeys = append(a.Passkeys, store.Passkey{ID: cred.ID, Name: name, RPID: rp, PublicKey: cred.PublicKey,
				SignCount: cred.SignCount, Created: now})
			return nil
		}); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /api/passkeys/{id}/delete", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		id := r.PathValue("id")
		if err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			keep := a.Passkeys[:0:0]
			for _, p := range a.Passkeys {
				if p.ID != id {
					keep = append(keep, p)
				}
			}
			if len(keep) == len(a.Passkeys) {
				return store.ErrNotFound
			}
			a.Passkeys = keep
			if len(keep) == 0 {
				a.PasswordLoginDisabled = false // never leave the dashboard without a way to sign in
			}
			return nil
		}); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /api/password-login", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Password string `json:"password"`
			Enabled  bool   `json:"enabled"`
		}
		if !decode(w, r, &in) || !s.reauth(w, r, in.Password) {
			return
		}
		if err := s.Store.UpdateAuth(func(a *store.AuthSettings) error {
			a.PasswordLoginDisabled = !in.Enabled
			return nil
		}); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))

	// sessions
	mux.HandleFunc("POST /api/sessions/revoke", s.auth(func(w http.ResponseWriter, r *http.Request) {
		if err := s.Store.RotateSecret(); err != nil {
			writeErr(w, err)
			return
		}
		s.setSession(w, r) // keep the session that asked
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
}
