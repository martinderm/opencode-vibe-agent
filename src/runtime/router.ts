// Where a request finds the plugin generation that serves it (ARCHITECTURE §3.8).
//
// OpenCode caches one `LanguageModelV3` per location and reuses it after a plugin
// reload, so a model created by a disposed generation would still call the
// `Sessions` it captured — and every turn on it would be refused as shutting
// down. The `model.request` hook of the live generation writes its id, and this
// map is what that id resolves to.
//
// This is a router, not a shared runtime: each generation still owns its children,
// its permissions and its storage. An entry is per location because every location
// activates its own generation, and the id is the only thing two of them share.
//
// The map lives on the process, not on this module. The reload that replaces this
// module is the case the router exists for, and a module-level map would come back
// empty in the instance that replaced it: the generation that is still serving would
// answer no request, and every cached model would be refused for having no live
// generation behind it. The key is a `Symbol.for`, so the load after this one lands
// on the same entry, beside the child and settled registries `process.ts` keeps.

import type { Sessions } from "../acp/sessions.ts"

/** The key a re-import has to land on. It names a global, not this package (§3.8). */
const GENERATIONS = Symbol.for("opencode.vibe-agent.generations")
type Generations = Map<string, Sessions>
// SAFETY: `Object(globalThis)` erases the declared type of the global object. The only property
// read through it is this module's own symbol key, which nothing else can name, and the value
// written there is the map this statement builds: an absent entry is the first load.
const generations: Generations = ((Object(globalThis) as Record<symbol, Generations | undefined>)[GENERATIONS] ??=
  new Map())

/** Records the runtime of one activation. A re-registered id belongs to the newest. */
export function register(id: string, sessions: Sessions): void {
  generations.set(id, sessions)
}

/** The runtime a request routes to, when a live generation still owns the id. */
export function resolve(id: string | undefined): Sessions | undefined {
  return id === undefined ? undefined : generations.get(id)
}

/**
 * Forgets one generation's runtime. It deletes only when the stored value is that
 * same object, so a stale finalizer can never remove a newer registration.
 */
export function retire(id: string, sessions: Sessions): void {
  if (generations.get(id) === sessions) generations.delete(id)
}
