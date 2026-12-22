package system

import (
	"strings"
	"testing"
)

func TestNeverSetUp(t *testing.T) {
	// what "ip link add wg0 type wireguard" leaves behind
	const (
		link = `[{"ifname":"wg0","flags":["POINTOPOINT","NOARP"],"linkinfo":{"info_kind":"wireguard"},"addr_info":[]}]`
		dump = "(none)\t(none)\t0\toff\n"
	)
	if !neverSetUp(link, dump) {
		t.Error("a fresh interface should count as never set up")
	}

	// any sign of use, or output we can't make sense of, and we keep our hands off
	for name, l := range map[string]string{
		"up":            strings.Replace(link, `"NOARP"`, `"NOARP","UP"`, 1),
		"has an alias":  strings.Replace(link, `"flags"`, `"ifalias":"office","flags"`, 1),
		"has an IP":     strings.Replace(link, `"addr_info":[]`, `"addr_info":[{"local":"10.8.0.1"}]`, 1),
		"not WireGuard": strings.Replace(link, `"wireguard"`, `"dummy"`, 1),
		"no flags":      strings.Replace(link, `["POINTOPOINT","NOARP"]`, `[]`, 1),
		"no interface":  `[]`,
		"not JSON":      `wg0`,
	} {
		if l == link || neverSetUp(l, dump) {
			t.Errorf("%s: should be left alone", name)
		}
	}
	for name, d := range map[string]string{
		"has a key":    "PRIVATE=\tPUBLIC=\t0\toff\n",
		"has a port":   "(none)\t(none)\t51820\toff\n",
		"has a fwmark": "(none)\t(none)\t0\t0xca6c\n",
		"has a peer":   dump + "PEER=\t(none)\t(none)\t10.8.0.2/32\t0\t0\t0\toff\n",
		"no output":    "",
	} {
		if neverSetUp(link, d) {
			t.Errorf("%s: should be left alone", name)
		}
	}
}
