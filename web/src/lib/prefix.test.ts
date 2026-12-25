import { describe, expect, it } from "vitest"

import { badPrefixes, isInside, isPrefix, isPublic } from "@/lib/prefix"

describe("isPrefix", () => {
  it.each(["10.0.0.0/8", "192.168.21.114", "0.0.0.0/0", "fd00:1::/64", "::/0", "::ffff:1.2.3.4"])("takes %s", (s) =>
    expect(isPrefix(s)).toBe(true),
  )
  it.each([
    "garbage",
    "10.0.0/8",
    "10.0.0.256",
    "10.0.0.0/33",
    "10.0.0.0/",
    "10.0.0.0.",
    "fd00::/129",
    "fd00:::1",
    "1/2/3",
  ])("refuses %s", (s) => expect(isPrefix(s)).toBe(false))
})

describe("badPrefixes", () => {
  it("waits for the entry being typed", () => {
    expect(badPrefixes("nope, 192.168.", true)).toEqual(["nope"])
    expect(badPrefixes("nope, 192.168. ", true)).toEqual(["nope", "192.168."])
    expect(badPrefixes("nope, 192.168.", false)).toEqual(["nope", "192.168."])
  })
})

describe("isInside", () => {
  it("knows a device from its whole network", () => {
    expect(isInside("192.168.21.114", ["192.168.21.0/24"])).toBe(true)
    expect(isInside("192.168.21.0/24", ["192.168.21.2/32"])).toBe(false)
    expect(isInside("fd00:1::/64", ["10.0.0.0/8", "fd00::/16"])).toBe(true)
  })
})

describe("isPublic", () => {
  it("tells internet addresses from private networks and default routes", () => {
    expect(
      ["8.8.8.8", "2001:db8::/32", "10.0.0.0/8", "fd00::/8", "0.0.0.0/0", "8000::/1", "nope"].filter(isPublic),
    ).toEqual(["8.8.8.8", "2001:db8::/32"])
  })
})
