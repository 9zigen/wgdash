package system

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// WireGuard reports refused handshakes only as kernel debug messages, which are off by default.
// Dynamic debug turns on just the lines that matter, so the kernel log gets one line per
// refusal (rate-limited by the kernel) and not one per keepalive.

var dynDebugControl = []string{"/proc/dynamic_debug/control", "/sys/kernel/debug/dynamic_debug/control"}

var wgRefusalFormats = []string{"Invalid handshake", "Invalid MAC of handshake", "unallowed src IP"}

// ErrNoDynamicDebug means the kernel cannot print WireGuard's debug messages.
var ErrNoDynamicDebug = errors.New("this kernel cannot report refused handshakes: dynamic debug " +
	"(CONFIG_DYNAMIC_DEBUG) is not available")

// SetRefusalLogging turns WireGuard's messages about refused handshakes on or off. The
// wireguard module must be loaded, which it is once a network exists.
func (s *System) SetRefusalLogging(on bool) error {
	if s.DryRun {
		return nil
	}
	ctl := ""
	for _, p := range dynDebugControl {
		if _, err := os.Stat(p); err == nil {
			ctl = p
			break
		}
	}
	if ctl == "" {
		if on {
			return ErrNoDynamicDebug
		}
		return nil
	}
	flag := "-p"
	if on {
		flag = "+p"
	}
	for _, f := range wgRefusalFormats {
		// one query per write: the kernel rejects the whole write if one query fails
		q := fmt.Sprintf("module wireguard format %q %s\n", f, flag)
		if err := os.WriteFile(ctl, []byte(q), 0o644); err != nil {
			if on {
				return fmt.Errorf("cannot turn on WireGuard's kernel messages (%s): %w", ctl, err)
			}
		}
	}
	return nil
}

// StopRefusalLogging turns the refusal messages off if wgdash turned them on, for when nothing
// will read them any more (the service stops, or everything is torn down).
func (s *System) StopRefusalLogging() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.refusalsOn {
		s.stopRefusals()
	}
}

func (s *System) stopRefusals() { // caller holds s.mu
	_ = s.SetRefusalLogging(false)
	s.refusalsOn = false
}

// WatchKernel calls fn with every new kernel log line until ctx ends. It reads the journal
// (journalctl -k), which works inside the service's sandbox where /dev/kmsg is hidden. If
// journalctl is missing or exits, it waits and tries again.
func (s *System) WatchKernel(ctx context.Context, fn func(line string)) {
	if s.DryRun {
		return
	}
	for ctx.Err() == nil {
		cmd := exec.CommandContext(ctx, "journalctl", "-k", "-f", "-n", "0", "-o", "cat", "-q")
		out, err := cmd.StdoutPipe()
		if err == nil {
			err = cmd.Start()
		}
		if err == nil {
			sc := bufio.NewScanner(out)
			sc.Buffer(make([]byte, 64*1024), 64*1024)
			for sc.Scan() {
				if line := sc.Text(); strings.Contains(line, ": ") {
					fn(line)
				}
			}
			_ = cmd.Wait()
		}
		select {
		case <-ctx.Done():
		case <-time.After(30 * time.Second):
		}
	}
}
