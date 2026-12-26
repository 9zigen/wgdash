import { describe, expect, it } from "vitest"

import { compareFingerprint } from "@/lib/moved"

const FP = "EC:F3:77:1E:2E:5C:17:24:14:55:A4:60:E2:33:38:C6:2F:05:3E:5D:C1:E9:9D:85:14:52:79:59:10:12:7A:0A"
const HEX = FP.replaceAll(":", "")

describe("compareFingerprint", () => {
  it("reads the formats browsers show", () => {
    expect(compareFingerprint(FP, FP)).toBe("match")
    expect(compareFingerprint(FP.toLowerCase().replaceAll(":", " "), FP)).toBe("match")
    expect(compareFingerprint(HEX.toLowerCase(), FP)).toBe("match")
    // Firefox breaks it over lines; Chrome's label has hex digits of its own
    expect(compareFingerprint(`SHA-256 Fingerprint\n${FP.slice(0, 47)}\n${FP.slice(48)}`, FP)).toBe("match")
  })

  it("is not thrown off by hex digits in a label right before it", () => {
    expect(compareFingerprint(`SHA256:${HEX}`, FP)).toBe("match")
    expect(compareFingerprint(`sha256 Fingerprint=${FP}`, FP)).toBe("match")
  })

  it("tells another certificate from one that is not all there", () => {
    expect(compareFingerprint("", FP)).toBe("empty")
    expect(compareFingerprint("  ", FP)).toBe("empty")
    expect(compareFingerprint(FP.slice(0, 59), FP)).toBe("partial") // a SHA-1 fingerprint is this long
    expect(compareFingerprint("see the warning", FP)).toBe("partial")
    expect(compareFingerprint(FP.slice(0, -1) + "B", FP)).toBe("mismatch")
  })
})
