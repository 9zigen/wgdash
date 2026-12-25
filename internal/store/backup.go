package store

// Backups: the configuration (networks, peers with their keys, links, server settings) as one
// JSON document, optionally encrypted with a passphrase. Sign-in settings are deliberately not
// part of it, so restoring a backup can never lock the admin out or weaken the login.

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/json"
	"time"

	"golang.org/x/crypto/scrypt"
)

const backupFormat = 1

type backupFile struct {
	Format    int    `json:"wgdash_backup"`
	Created   int64  `json:"created"`
	Version   string `json:"version"`
	Encrypted bool   `json:"encrypted"`
	// plain
	State *State `json:"state,omitempty"`
	// encrypted: scrypt(passphrase, salt) -> AES-256-GCM(nonce, state JSON)
	Salt  string `json:"salt,omitempty"`
	Nonce string `json:"nonce,omitempty"`
	Data  string `json:"data,omitempty"`
}

// Export returns the configuration without anything related to signing in.
func (s *Store) Export() *State {
	st := s.Snapshot()
	set := st.Settings
	st.Settings = Settings{Endpoint: set.Endpoint, WANIface: set.WANIface, DefaultDNS: set.DefaultDNS, KeepPorts: set.KeepPorts}
	return st
}

func backupKey(passphrase string, salt []byte) ([]byte, error) {
	return scrypt.Key([]byte(passphrase), salt, 1<<15, 8, 1, 32)
}

// EncodeBackup serialises st. With a passphrase the content is encrypted.
func EncodeBackup(st *State, version, passphrase string) ([]byte, error) {
	f := backupFile{Format: backupFormat, Created: time.Now().Unix(), Version: version}
	if passphrase == "" {
		f.State = st
		return json.MarshalIndent(f, "", "  ")
	}
	plain, err := json.Marshal(st)
	if err != nil {
		return nil, err
	}
	salt, nonce := randBytes(16), randBytes(12)
	key, err := backupKey(passphrase, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	enc := base64.StdEncoding
	f.Encrypted = true
	f.Salt, f.Nonce = enc.EncodeToString(salt), enc.EncodeToString(nonce)
	f.Data = enc.EncodeToString(gcm.Seal(nil, nonce, plain, nil))
	return json.MarshalIndent(f, "", "  ")
}

// BackupEncrypted reports whether data is a backup that needs a passphrase.
func BackupEncrypted(data []byte) bool {
	var f backupFile
	return json.Unmarshal(data, &f) == nil && f.Format > 0 && f.Encrypted
}

// DecodeBackup reads a backup written by EncodeBackup.
func DecodeBackup(data []byte, passphrase string) (*State, error) {
	var f backupFile
	if err := json.Unmarshal(data, &f); err != nil || f.Format == 0 {
		return nil, verr("this file is not a wgdash backup")
	}
	if f.Format > backupFormat {
		return nil, verr("this backup was made by a newer wgdash (%s) – update first", f.Version)
	}
	if !f.Encrypted {
		if f.State == nil {
			return nil, verr("this backup is empty")
		}
		return f.State, nil
	}
	if passphrase == "" {
		return nil, verr("this backup is protected with a passphrase")
	}
	enc := base64.StdEncoding
	salt, e1 := enc.DecodeString(f.Salt)
	nonce, e2 := enc.DecodeString(f.Nonce)
	box, e3 := enc.DecodeString(f.Data)
	if e1 != nil || e2 != nil || e3 != nil || len(nonce) != 12 {
		return nil, verr("this backup is damaged")
	}
	key, err := backupKey(passphrase, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plain, err := gcm.Open(nil, nonce, box, nil)
	if err != nil {
		return nil, verr("wrong passphrase, or the backup is damaged")
	}
	st := &State{}
	if err := json.Unmarshal(plain, st); err != nil {
		return nil, verr("this backup is damaged")
	}
	return st, nil
}

// Restore replaces networks, peers, links and the server settings with those of a backup.
// The password, two-factor codes, passkeys, sessions and dashboard access settings are kept
// as they are. The whole result is validated before anything is written.
func (s *Store) Restore(in *State) error {
	if len(in.Networks) == 0 {
		return verr("this backup contains no networks")
	}
	return s.mutate(func(st *State) error {
		st.Networks, st.Peers, st.Links, st.OneWay = in.Networks, in.Peers, in.Links, in.OneWay
		if st.Peers == nil {
			st.Peers = []Peer{}
		}
		if st.Links == nil {
			st.Links = [][2]string{}
		}
		if st.OneWay == nil { // made before one-way links existed
			st.OneWay = [][2]string{}
		}
		for i := range st.Peers {
			p := &st.Peers[i]
			if p.ClientAllowedIPs == nil {
				p.ClientAllowedIPs = []string{}
			}
			if p.RoutedSubnets == nil {
				p.RoutedSubnets = []string{}
			}
			if p.PublicPrefixes == nil {
				p.PublicPrefixes = []string{}
			}
		}
		for i := range st.Networks {
			if st.Networks[i].PrivateKey == "" {
				return verr("this backup has no key for network %q", st.Networks[i].Name)
			}
		}
		st.Settings.Endpoint, st.Settings.WANIface = in.Settings.Endpoint, in.Settings.WANIface
		st.Settings.DefaultDNS, st.Settings.KeepPorts = in.Settings.DefaultDNS, in.Settings.KeepPorts
		return nil
	})
}
