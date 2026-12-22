package store

import (
	"path/filepath"
	"strings"
	"testing"
)

func ptr[T any](v T) *T { return &v }

func open(t *testing.T, path string) *Store {
	t.Helper()
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func netInput(n Network) NetworkInput {
	return NetworkInput{Name: n.Name, Iface: n.Iface, Port: n.Port, CIDR: n.CIDR, CIDR6: n.CIDR6,
		MTU: n.MTU, DNS: n.DNS, Egress: n.Egress, ExitPeerID: n.ExitPeerID, Isolate: n.Isolate}
}

// A change written by another process (the CLI) must be picked up by a running server and
// survive its next mutation.
func TestPicksUpExternalWrites(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	server := open(t, path)
	cli := open(t, path)
	if err := cli.SetPassword("correct horse"); err != nil {
		t.Fatal(err)
	}
	if !VerifyPassword("correct horse", server.Snapshot().Settings.AdminHash) {
		t.Fatal("server did not see the password set by the CLI")
	}
	if err := server.UpdateSettings(SettingsInput{Endpoint: ptr("vpn.example.com")}); err != nil {
		t.Fatal(err)
	}
	if !VerifyPassword("correct horse", open(t, path).Snapshot().Settings.AdminHash) {
		t.Fatal("server mutation reverted the password on disk")
	}
}

func TestIPv6ChangeKeepsIPv4Addresses(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "state.json"))
	n := s.Snapshot().Networks[0]
	var ids []string
	for _, name := range []string{"a", "b", "c"} {
		id, err := s.AddPeer(PeerInput{Name: ptr(name), NetworkID: &n.ID})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if err := s.DeletePeer(ids[1]); err != nil {
		t.Fatal(err)
	}
	in := netInput(n)
	in.CIDR6 = "fd00:8::/64"
	if err := s.UpdateNetwork(n.ID, in); err != nil {
		t.Fatal(err)
	}
	c := s.Snapshot().Peer(ids[2])
	if c.Address != "10.8.0.4" || c.Address6 != "fd00:8::4" {
		t.Fatalf("got %s / %s, want 10.8.0.4 / fd00:8::4", c.Address, c.Address6)
	}
	in.CIDR6 = ""
	if err := s.UpdateNetwork(n.ID, in); err != nil {
		t.Fatal(err)
	}
	if c := s.Snapshot().Peer(ids[2]); c.Address != "10.8.0.4" || c.Address6 != "" {
		t.Fatalf("got %s / %q after removing IPv6", c.Address, c.Address6)
	}
}

func TestRejectsUnsafeText(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "state.json"))
	n := s.Snapshot().Networks[0]
	if _, err := s.AddPeer(PeerInput{Name: ptr("phone\nfoo"), NetworkID: &n.ID}); err == nil {
		t.Fatal("peer name with a line break accepted")
	}
	if _, err := s.AddPeer(PeerInput{Name: ptr("p"), NetworkID: &n.ID, DNS: ptr("1.1.1.1\nPostUp = id")}); err == nil {
		t.Fatal("DNS with a line break accepted")
	}
	if _, err := s.AddPeer(PeerInput{Name: ptr("p"), NetworkID: &n.ID, DNS: ptr("1.1.1.1, 2606:4700::1111, lan.example")}); err != nil {
		t.Fatal(err)
	}
	in := netInput(n)
	in.Name = "a\nb"
	if err := s.UpdateNetwork(n.ID, in); err == nil {
		t.Fatal("network name with a line break accepted")
	}
	if err := s.UpdateSettings(SettingsInput{Endpoint: ptr("vpn.example.com:51820")}); err == nil {
		t.Fatal("endpoint with a port accepted")
	}
	if err := s.UpdateSettings(SettingsInput{Endpoint: ptr("[2001:db8::1]")}); err != nil {
		t.Fatal(err)
	}
	if e := s.Snapshot().Settings.Endpoint; e != "2001:db8::1" {
		t.Fatalf("endpoint stored as %q", e)
	}
	if err := s.UpdateSettings(SettingsInput{Endpoint: ptr("vpn.example.com.")}); err != nil {
		t.Fatal(err)
	}
	if e := s.Snapshot().Settings.Endpoint; e != "vpn.example.com" {
		t.Fatalf("endpoint stored as %q, want it without the final dot", e)
	}
}

func TestIPv6SubnetMustFitHostRange(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "state.json"))
	n := s.Snapshot().Networks[0]
	in := netInput(n)
	in.CIDR6 = "fd00::/126"
	if err := s.UpdateNetwork(n.ID, in); err == nil {
		t.Fatal("a /126 accepted next to an IPv4 /24")
	}
	in.CIDR6 = "fd00::/120"
	if err := s.UpdateNetwork(n.ID, in); err != nil {
		t.Fatal(err)
	}
}

func TestBackupRestore(t *testing.T) {
	src := open(t, filepath.Join(t.TempDir(), "state.json"))
	if err := src.SetPassword("source password"); err != nil {
		t.Fatal(err)
	}
	n := src.Snapshot().Networks[0]
	pid, err := src.AddPeer(PeerInput{Name: ptr("phone"), NetworkID: &n.ID})
	if err != nil {
		t.Fatal(err)
	}
	if err := src.UpdateSettings(SettingsInput{Endpoint: ptr("vpn.example.com"), AccessAllow: &[]string{"10.8.0.0/24"}}); err != nil {
		t.Fatal(err)
	}
	if err := src.UpdateAuth(func(a *AuthSettings) error { a.TOTPSecret = "JBSWY3DPEHPK3PXP"; return nil }); err != nil {
		t.Fatal(err)
	}
	want := src.Snapshot().Peer(pid)

	for _, pass := range []string{"", "correct horse battery"} {
		data, err := EncodeBackup(src.Export(), "v9.9.9", pass)
		if err != nil {
			t.Fatal(err)
		}
		// nothing about signing in ever leaves in a backup
		for _, secret := range []string{"admin_hash", "JBSWY3DPEHPK3PXP", "totp_secret", `"secret"`} {
			if strings.Contains(string(data), secret) {
				t.Fatalf("backup (passphrase %q) contains %s", pass, secret)
			}
		}
		if (pass != "") != BackupEncrypted(data) {
			t.Fatalf("BackupEncrypted wrong for passphrase %q", pass)
		}
		if pass != "" {
			if strings.Contains(string(data), want.PrivateKey) || strings.Contains(string(data), "phone") {
				t.Fatal("encrypted backup contains readable keys or names")
			}
			if _, err := DecodeBackup(data, ""); err == nil {
				t.Fatal("encrypted backup opened without a passphrase")
			}
			if _, err := DecodeBackup(data, "wrong"); err == nil {
				t.Fatal("encrypted backup opened with the wrong passphrase")
			}
		}
		st, err := DecodeBackup(data, pass)
		if err != nil {
			t.Fatal(err)
		}

		// restore onto a different server: the configuration comes over, its login stays its own
		dst := open(t, filepath.Join(t.TempDir(), "state.json"))
		if err := dst.SetPassword("target password"); err != nil {
			t.Fatal(err)
		}
		before := dst.Snapshot().Settings
		if err := dst.Restore(st); err != nil {
			t.Fatal(err)
		}
		after := dst.Snapshot()
		got := after.Peer(pid)
		if got == nil || got.PrivateKey != want.PrivateKey || got.PSK != want.PSK || got.Address != want.Address {
			t.Fatalf("peer not restored: %+v", got)
		}
		if after.Networks[0].PrivateKey != n.PrivateKey || after.Settings.Endpoint != "vpn.example.com" {
			t.Fatal("network key or endpoint not restored")
		}
		if after.Settings.AdminHash != before.AdminHash || after.Settings.Secret != before.Secret ||
			!VerifyPassword("target password", after.Settings.AdminHash) {
			t.Fatal("restore changed the target's login")
		}
		if after.Settings.Auth.TOTPSecret != "" || len(after.Settings.AccessAllow) != 0 {
			t.Fatal("restore brought sign-in settings along")
		}
	}

	// rubbish and inconsistent backups are refused, and the state stays as it was
	dst := open(t, filepath.Join(t.TempDir(), "state.json"))
	if _, err := DecodeBackup([]byte(`{"hello":1}`), ""); err == nil {
		t.Fatal("a random JSON file was accepted as a backup")
	}
	bad := src.Export()
	bad.Peers[0].NetworkID = "net-missing"
	if err := dst.Restore(bad); err == nil {
		t.Fatal("inconsistent backup restored")
	}
	if len(dst.Snapshot().Peers) != 0 {
		t.Fatal("failed restore changed the state")
	}
}
