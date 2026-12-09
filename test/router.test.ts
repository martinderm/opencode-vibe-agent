// The generation router (ARCHITECTURE §3.8): which runtime a request belongs to, and that a
// registration is only ever removed by the generation that owns it.
//
// These cases use the `Sessions` type as an opaque handle — no child is started —
// because the map is what is under test, not the runtime in it.

import { describe, expect, test } from "bun:test"
import type { Sessions } from "../src/acp/sessions.ts"
import { register, resolve, retire } from "../src/runtime/router.ts"

/** A stand-in for one activation's runtime: the map only compares identities. */
function runtime(): Sessions {
  return {} as Sessions
}

describe("the generation router", () => {
  test("a registered generation resolves to its own runtime", () => {
    const first = runtime()
    register("generation-a", first)
    expect(resolve("generation-a")).toBe(first)
    expect(resolve("generation-unknown")).toBeUndefined()
    expect(resolve(undefined)).toBeUndefined()
  })

  test("a retired generation resolves nowhere", () => {
    const first = runtime()
    register("generation-b", first)
    retire("generation-b", first)
    expect(resolve("generation-b")).toBeUndefined()
  })

  test("a stale finalizer cannot remove a newer registration of the same id", () => {
    const stale = runtime()
    const live = runtime()
    register("generation-c", stale)
    // The location was reloaded before the stale finalizer ran: the id now belongs
    // to another generation, whose runtime must survive it.
    register("generation-c", live)
    retire("generation-c", stale)
    expect(resolve("generation-c")).toBe(live)
    retire("generation-c", live)
    expect(resolve("generation-c")).toBeUndefined()
  })

  test("retiring an id that was never registered changes nothing", () => {
    const first = runtime()
    register("generation-d", first)
    retire("generation-never-registered", first)
    expect(resolve("generation-d")).toBe(first)
    retire("generation-d", first)
  })
})

// A reload replaces this module while the process — and the model the host cached from the
// generation before — stay alive, so what one instance registered has to be what the next one
// resolves (ARCHITECTURE §3.8). Bun keys a module by its whole specifier, query included, so a
// second import is the second module instance a re-import produces.
describe("the generation router across a reload", () => {
  /** The specifier as a value, so nothing here resolves it as a path at type check time. */
  const RELOADED = "../src/runtime/router.ts?reload=1"

  /** The module as the next load of it sees it: another instance, the same process. */
  async function reloaded(): Promise<typeof import("../src/runtime/router.ts")> {
    return import(RELOADED)
  }

  test("a generation registered before the reload resolves through the instance after it", async () => {
    const next = await reloaded()
    // Without two instances this case proves nothing about a reload.
    expect(next.register).not.toBe(register)

    const before = runtime()
    register("generation-reload", before)
    expect(next.resolve("generation-reload")).toBe(before)

    // And the other way round: one registry, whichever instance wrote the entry.
    const after = runtime()
    next.register("generation-reload-back", after)
    expect(resolve("generation-reload-back")).toBe(after)

    // A retirement made by the newer instance is a retirement of that one registry, and a
    // generation nobody registered is still refused by both.
    next.retire("generation-reload", before)
    expect(resolve("generation-reload")).toBeUndefined()
    expect(next.resolve("generation-unknown")).toBeUndefined()
    retire("generation-reload-back", after)
  })
})
