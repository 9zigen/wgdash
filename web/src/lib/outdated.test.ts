import { describe, expect, it } from "vitest"

import { mayReload } from "@/lib/outdated"

describe("mayReload", () => {
  it("reloads once, and again only much later", () => {
    const kept = new Map<string, string>()
    const store = {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
    }
    const t = 1_700_000_000_000
    expect(mayReload(store, t)).toBe(true)
    expect(mayReload(store, t + 5_000)).toBe(false)
    expect(mayReload(store, t + 120_000)).toBe(true)
  })
  it("does not try where it can't remember", () => {
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error("full")
      },
    }
    expect(mayReload(broken, 1_700_000_000_000)).toBe(false)
  })
})
