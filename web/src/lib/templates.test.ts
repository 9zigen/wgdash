import { describe, expect, it } from "vitest"

import type { AppState } from "@/lib/api"
import { defaultNetworkFor, PEER_TEMPLATES } from "@/lib/templates"

describe("defaultNetworkFor", () => {
  const role = (id: string) => PEER_TEMPLATES.find((t) => t.id === id)
  const state = (...networks: [id: string, egress: string, isolate: boolean][]) =>
    ({ networks: networks.map(([id, egress, isolate]) => ({ id, egress, isolate })) }) as unknown as AppState

  it("puts a site where it can reach the others", () => {
    const s = state(["main", "nat", false], ["iot", "none", true], ["bridge", "none", false])
    expect(defaultNetworkFor(s, role("site"))).toBe("bridge")
    expect(defaultNetworkFor(state(["iot", "none", true], ["main", "nat", false]), role("site"))).toBe("main")
    expect(defaultNetworkFor(state(["main", "nat", true], ["iot", "none", true]), role("site"))).toBe("iot")
  })
  it("gives a device the internet", () => {
    expect(defaultNetworkFor(state(["iot", "none", false], ["main", "nat", true]), role("device"))).toBe("main")
  })
  it("keeps the network someone came from", () => {
    expect(defaultNetworkFor(state(["iot", "none", true], ["main", "nat", false]), role("site"), "iot")).toBe("iot")
  })
})
