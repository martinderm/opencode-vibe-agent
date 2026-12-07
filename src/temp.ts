// Temp hygiene for the discovery scratch area (ARCHITECTURE §3.7).
//
// One parent, one throwaway directory per refresh, and a sweep of what an earlier host
// left behind. The parent is a fixed path under the temp directory, so it is the one
// thing here that something else could pre-create: a link that redirects the sweep into
// someone else's tree, another user's world-writable directory on a shared `/tmp`, or a
// stray file. Nothing is used or swept unless the parent is provably this plugin's own,
// and a parent that is not falls back to the plain directory 0.1.1 created.
//
// The sweep is best effort and reports why it left something rather than throwing. The
// removal helper is not: `rmWithRetry` throws after its last attempt by design, and the
// callers that must stay quiet are the ones that wrap it.

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, type Stats } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** The one parent a discovery scratch directory lives under. */
export const SCRATCH_PARENT = "opencode-vibe-agent"

/** How old an abandoned scratch directory is before a sweep may remove it. */
export const SCRATCH_TTL_MS = 30 * 60 * 1000

/**
 * At most this many abandoned directories are swept in one activation.
 *
 * One budget, not one per directory: 0.1.1's leftovers and the managed parent's are both
 * this plugin's, so an activation that finds a pile of one must not spend the whole host's
 * loop on it and then start on the other.
 */
export const SWEEP_LIMIT = 200

/** The name 0.1.1 gave a discovery directory, used when the parent is refused. */
export const LEGACY_SCRATCH = "vibe-agent-discovery-"

/** How many times one removal is attempted before the failure is reported. */
const ATTEMPTS = 5

/** Where the discovery scratch area lives: one directory under the temp directory. */
export function scratchParent(temp = tmpdir()): string {
  return join(temp, SCRATCH_PARENT)
}

/**
 * Removes a directory tree, retrying while a lock clears.
 *
 * `fs.rmSync` retries on its own in Node, but Bun 1.3.14 ignores `maxRetries` and
 * `retryDelay` here: against a directory a live child held as its cwd, `rmSync` with
 * `maxRetries: 20, retryDelay: 100` still threw `EBUSY` after 1 ms. That is exactly the
 * Windows case this function exists for — the child is still exiting when the plugin
 * discards its scratch directory — so the loop is written out.
 *
 * The wait is asynchronous, and that is the point: an activation runs this on the host's
 * own event loop, so a blocking sleep there is a host that cannot answer anything for the
 * length of the backoff — up to three quarters of a second when a child is slow to exit.
 * The timer is unref'd, so a cancelled teardown never holds the process open.
 */
export async function rmWithRetry(path: string, attempts = ATTEMPTS): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt + 1 >= attempts) throw error
      await pause(50 * 2 ** attempt)
    }
  }
}

/** The wait between two attempts: a timer, so the host's loop keeps running. */
async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export interface Scratch {
  /** The discovery directory this call created, and who created it. */
  readonly dir: string
  /** Why the managed parent was refused or what could not be swept; the caller logs it. */
  readonly note?: string
}

/**
 * Creates one discovery scratch directory under the managed parent.
 *
 * The parent is used only when it is provably this plugin's own: absent (it is then
 * created 0700) or a plain directory, not a link, and on POSIX owned by this user with
 * no group or other write bits. Otherwise nothing in it is read or removed, the note
 * says why, and the directory is a fresh `vibe-agent-discovery-*` beside it — exactly
 * what 0.1.1 created, so an unusable parent never costs a catalogue.
 *
 * 0.1.1's own directories are the other site: they sit in the temp root rather than under
 * the parent, so they are swept first and whatever the verdict is. A host that crashed
 * mid-refresh leaves one behind, and a plugin that only swept what it can use would never
 * reach it.
 *
 * `discard` is injectable so a removal that throws can be exercised, exactly as
 * `DiscoverInput.discard` injects the real one.
 */
export function createScratch(temp = tmpdir(), discard: (path: string) => void = oneTry): Scratch {
  const parent = join(temp, SCRATCH_PARENT)
  const verdict = usable(parent)
  const budget: Budget = { left: SWEEP_LIMIT }
  const stray = sweep(legacySite(temp), discard, budget)
  const notes: string[] = []
  if (stray !== undefined) notes.push(stray)
  if (!verdict.ok) {
    // The parent's own note leads, because it explains why this activation is using 0.1.1's
    // directory at all.
    notes.unshift(verdict.note)
    return { dir: legacy(temp), note: notes.join(" ") }
  }
  const swept = sweep(parentSite(parent), discard, budget)
  if (swept !== undefined) notes.push(swept)
  let dir: string | undefined
  let failure: unknown
  try {
    dir = mkdtempSync(join(parent, "discovery-"))
  } catch (error) {
    failure = error
  }
  if (dir === undefined) {
    notes.push(
      `vibe-agent: the discovery scratch area could not be used (${message(failure)}), so 0.1.1's own directory is ` +
        "used instead.",
    )
    return { dir: legacy(temp), note: notes.join(" ") }
  }
  return notes.length === 0 ? { dir } : { dir, note: notes.join(" ") }
}

/** 0.1.1's directory: created straight in the temp directory, and removed on every exit. */
function legacy(temp: string): string {
  return mkdtempSync(join(temp, LEGACY_SCRATCH))
}

type Verdict = { readonly ok: true } | { readonly ok: false; readonly note: string }

/**
 * Whether `parent` is provably this plugin's own.
 *
 * `lstat` is the whole point: it does not follow, so a link reports itself as one.
 * Verified under Bun 1.3.14 on Windows — a junction gives `isSymbolicLink(): true` and
 * `isDirectory(): false` from `lstat`, while `stat` follows it into the target.
 */
function usable(parent: string): Verdict {
  let entry: Stats
  try {
    entry = lstatSync(parent)
  } catch (error) {
    // SAFETY: `lstatSync` reports its own failures as errno exceptions, so `code` is there.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse(parent, `unreadable (${message(error)})`)
    // Created 0700 so no other account can plant an entry this sweep would look at.
    try {
      mkdirSync(parent, { recursive: true, mode: 0o700 })
    } catch (mkdirError) {
      return refuse(parent, `not creatable (${message(mkdirError)})`)
    }
    try {
      entry = lstatSync(parent)
    } catch (retryError) {
      return refuse(parent, `unreadable (${message(retryError)})`)
    }
  }
  if (entry.isSymbolicLink()) return refuse(parent, "a link")
  if (!entry.isDirectory()) return refuse(parent, "not a directory")
  if (process.platform !== "win32") {
    // On a shared `/tmp` the name is claimable by anyone: a directory this user does not
    // own, or one others can write, could hold entries planted for this sweep.
    const uid = process.getuid?.()
    if (uid !== undefined && entry.uid !== uid) return refuse(parent, "owned by another user")
    if ((entry.mode & 0o022) !== 0) return refuse(parent, "writable by other users")
  }
  return { ok: true }
}

function refuse(parent: string, why: string): Verdict {
  return { ok: false, note: `vibe-agent: the discovery scratch parent ${parent} is ${why}, so it is neither used nor swept.` }
}

/** One directory this plugin sweeps, and the words a note names it with. */
interface SweepSite {
  /** The directory whose entries are judged. */
  readonly root: string
  /** The names there that are this plugin's, so nothing else is ever a candidate. */
  readonly owns: (name: string) => boolean
  /** What a report calls the directory, opening the sentence about reading it. */
  readonly site: string
  /** What a report calls one leftover, opening the sentence about removing it. */
  readonly leftover: string
}

/** What one activation may still sweep. Both sites draw on it (§3.7). */
interface Budget {
  left: number
}

/** What a note calls one of 0.1.1's directories. */
const LEGACY_LEFTOVER = "an abandoned 0.1.1 discovery directory"

/** What a note calls one of the managed parent's. */
const DISCOVERY_LEFTOVER = "an abandoned discovery scratch directory"

/** 0.1.1's site: directories named with its own prefix, straight in the temp root. */
function legacySite(temp: string): SweepSite {
  return {
    root: temp,
    owns: (name) => name.startsWith(LEGACY_SCRATCH),
    site: "the temp directory",
    leftover: LEGACY_LEFTOVER,
  }
}

/** The managed parent's site: everything under it was created by this plugin. */
function parentSite(parent: string): SweepSite {
  return {
    root: parent,
    owns: (name) => name.startsWith("discovery-"),
    site: "the discovery scratch parent",
    leftover: DISCOVERY_LEFTOVER,
  }
}

/**
 * Removes the entries of this plugin's an earlier host abandoned.
 *
 * One `lstat` per candidate to prove it is a plain directory — a link planted inside the
 * directory is skipped, not entered — one removal attempt, and at most what is left of
 * `budget`. Nothing here sleeps or retries: it runs on the host's own loop, so a locked
 * directory is left with a note for the next activation instead.
 */
function sweep(site: SweepSite, discard: (path: string) => void, budget: Budget): string | undefined {
  let names: string[]
  try {
    names = readdirSync(site.root)
  } catch (error) {
    return `vibe-agent: ${site.site} could not be read (${message(error)}), so nothing was swept.`
  }
  const horizon = Date.now() - SCRATCH_TTL_MS
  let note: string | undefined
  for (const name of names) {
    if (budget.left <= 0) break
    // The directory may hold anything; only this plugin's own names are candidates.
    if (!site.owns(name)) continue
    const path = join(site.root, name)
    try {
      const entry = lstatSync(path)
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (entry.mtimeMs > horizon) continue
      // On a shared `/tmp` the name is claimable by anyone: another account's directory is
      // not this plugin's to remove, and the sticky bit would refuse it anyway.
      const uid = process.getuid?.()
      if (uid !== undefined && entry.uid !== uid) continue
    } catch {
      // Gone already, or unreadable: not this activation's removal.
      continue
    }
    try {
      discard(path)
      budget.left -= 1
    } catch (error) {
      note ??= `vibe-agent: ${site.leftover} could not be removed (${message(error)}), so it is left in place.`
    }
  }
  return note
}

/** The removal the sweep uses: one attempt, because a retry would stall the host's loop. */
function oneTry(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

/** The message of an unknown throwable, for a note that has to name it. */
export function message(error: unknown): string {
  // SAFETY: nothing about the shape is assumed; only a string `message` is read.
  const value = error as { message?: unknown } | undefined
  return typeof value?.message === "string" ? value.message : "unknown error"
}
