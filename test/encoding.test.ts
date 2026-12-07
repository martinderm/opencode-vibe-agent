// The sources are UTF-8, and stay UTF-8.
//
// An editor that decodes UTF-8 as CP1252 writes a file back that still compiles: only
// the comments change, so nothing else in the suite notices an em dash or a section
// sign that arrived one decode too late. The two trees below are the ones a change
// edits, and the marks are the ones a lossy decode leaves: U+FFFD, and the lead of a
// double-encoded U+2014, U+2026 or U+00A7, spelled as escapes so this file never
// matches itself.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dir, "..")

/** What ships, and what proves it. */
const TREES = ["src", "test"] as const

/** One mark a bad decode leaves, and what it stands for. */
const DAMAGE: ReadonlyArray<{ readonly lead: string; readonly means: string }> = [
  { lead: "\uFFFD", means: "a byte that is not UTF-8" },
  { lead: "\u00E2\u20AC", means: "a double-encoded em dash or ellipsis" },
  { lead: "\u00C2\u00A7", means: "a double-encoded section sign" },
]

function typescriptFiles(directory: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...typescriptFiles(path))
    else if (entry.name.endsWith(".ts")) found.push(path)
  }
  return found
}

describe("the sources are UTF-8", () => {
  test("no file carries a character a bad decode left behind", () => {
    const offenders: string[] = []
    for (const tree of TREES) {
      for (const path of typescriptFiles(join(ROOT, tree))) {
        const text = readFileSync(path, "utf8")
        for (const { lead, means } of DAMAGE) {
          if (text.includes(lead)) offenders.push(`${relative(ROOT, path)}: ${means}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
