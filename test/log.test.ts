// Where this plugin's own lines go (ARCHITECTURE §3.11).
//
// OpenCode does not record a plugin's stderr, so the `[vibe-agent]` line is only readable
// in a file this plugin writes itself: `opencode-vibe-agent.log` in the host's log
// directory, appended by every process, rotated at 1 MiB into one backup. The bounds are
// the contract — at most the cap plus one line per file, at most 2 MiB in the live file even
// when the platform refuses the rotation, at most 200 debug notes per activation, 400
// characters of any payload — and a write failure may never reach the plugin.
//
// Every case appends in a directory of its own under this run's temp root, so no case reads
// or writes the log directory of the machine running the suite.

import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEBUG_LINES,
  DEBUG_TEXT,
  LOG_BACKUP,
  LOG_CEILING,
  LOG_FILE,
  LOG_LIMIT,
  LogFile,
  logDirectory,
} from "../src/log.ts"
import { Notifier } from "../src/notify.ts"

/** `src/log.ts` itself, for the two processes that append at the same time. */
const LOG_SOURCE = join(import.meta.dir, "..", "src", "log.ts").replaceAll("\\", "/")

/** The instant every stamped line in this file carries, and the pid it is stamped with. */
const NOW = 1_700_000_000_000
const STAMP = "2023-11-14T22:13:20.000Z"
const PID = 4242

/** A directory of this test's own, so one case's file is not another's. */
function own(): string {
  return mkdtempSync(join(tmpdir(), "vibe-log-"))
}

/** A log with the clock and the pid pinned, and its stderr half collected. */
function rig(directory = own()) {
  const lines: string[] = []
  return {
    directory,
    lines,
    log: new LogFile({ directory, write: (line) => lines.push(line), now: () => NOW, pid: PID }),
  }
}

/** Every line of a file, without the newline that ended each one. */
function linesOf(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").slice(0, -1)
}

/**
 * A log whose rotation the platform refuses, the way Windows refuses one for a file another
 * process holds open: `rename` answers `EPERM` until the handle is released.
 *
 * The refusal is injected rather than reproduced because it cannot be: libuv opens a file
 * with every share mode on, so a child of ours holding it does not refuse our own rename.
 * What refuses one in the field is somebody else's handle — an editor, a scanner — and the
 * module already takes its clock and its writer this way.
 */
function refused() {
  const directory = own()
  const lines: string[] = []
  let holding = true
  const log = new LogFile({
    directory,
    write: (line) => lines.push(line),
    now: () => NOW,
    pid: PID,
    rename: (from, to) => {
      if (!holding) return renameSync(from, to)
      const denied: NodeJS.ErrnoException = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`)
      denied.code = "EPERM"
      throw denied
    },
  })
  return {
    directory,
    lines,
    log,
    /** The live file this case is bounded by. */
    live: join(directory, LOG_FILE),
    /** Releases the handle, so every rotation from here on succeeds. */
    release: () => {
      holding = false
    },
    /** The note a refused rotation past the ceiling owes, once per process. */
    notes: () => lines.filter((line) => line.includes("log.rotation_blocked")),
  }
}

describe("the log directory", () => {
  test("it is the host's own, under XDG_DATA_HOME when that names one", () => {
    expect(logDirectory({ XDG_DATA_HOME: "/xdg" }, "/home/u")).toBe(join("/xdg", "opencode", "log"))
  })

  test("it falls back to ~/.local/share, which is the directory the host roots its logs on", () => {
    // OpenCode applies the XDG default on every platform (`@opencode/util`'s `global-roots`),
    // so this is also the answer on Windows: `%USERPROFILE%\.local\share\opencode\log`.
    expect(logDirectory({}, "/home/u")).toBe(join("/home/u", ".local", "share", "opencode", "log"))
    expect(logDirectory({}, "C:\\Users\\u")).toBe(join("C:\\Users\\u", ".local", "share", "opencode", "log"))
  })

  test("an empty XDG_DATA_HOME is the variable set to nothing, not a directory", () => {
    expect(logDirectory({ XDG_DATA_HOME: "" }, "/home/u")).toBe(join("/home/u", ".local", "share", "opencode", "log"))
  })
})

describe("one line", () => {
  test("it is stamped with the instant and the pid, in the one file this plugin keeps", () => {
    const { directory, log } = rig()
    log.line("[vibe-agent] runtime.resolved /usr/local/bin/vibe-acp v3.2.0")
    expect(linesOf(join(directory, LOG_FILE))).toEqual([
      `${STAMP} [${PID}] [vibe-agent] runtime.resolved /usr/local/bin/vibe-acp v3.2.0`,
    ])
    // One file, and no second one for this process: the owner's requirement is a log a
    // maintainer can find, not a directory of them.
    expect(readdirSync(directory)).toEqual([LOG_FILE])
  })

  test("stderr is written first and carries no stamp, exactly as it did before", () => {
    const { lines, log } = rig()
    log.line("[vibe-agent] catalog.empty discovery returned no model")
    expect(lines).toEqual(["[vibe-agent] catalog.empty discovery returned no model"])
  })

  test("a notice that carries a child's stderr tail is still one stamped line in the file", () => {
    // `sanitize` strips control sequences and keeps the newlines a failing child's tail is made
    // of, and that message is one notice. The file's unit is a line — every file line carries
    // the instant and the pid (§3.11) — so the tail is escaped there, while stderr keeps the
    // reading it always had.
    const { directory, lines, log } = rig()
    const tail = "[vibe-agent] discovery.failed [stderr: boom\n  at once\n]"
    log.line(tail)
    expect(linesOf(join(directory, LOG_FILE))).toEqual([
      `${STAMP} [${PID}] [vibe-agent] discovery.failed [stderr: boom\\n  at once\\n]`,
    ])
    expect(lines).toEqual([tail])
  })

  test("the host's log directory is created when the host has written none", () => {
    const directory = join(own(), "log")
    const log = new LogFile({ directory, write: () => {}, now: () => NOW, pid: PID })
    log.line("[vibe-agent] skill.registered opencode-vibe-agent")
    expect(linesOf(join(directory, LOG_FILE))).toEqual([`${STAMP} [${PID}] [vibe-agent] skill.registered opencode-vibe-agent`])
  })

  test("a directory the host removed under a running process is made again, and costs the line nothing", () => {
    const { directory, lines, log } = rig()
    log.line("[vibe-agent] skill.registered opencode-vibe-agent")
    // The directory is made once per process rather than once per line, so a host that
    // cleans its logs out from under a plugin is the one case that has to make it again.
    rmSync(directory, { recursive: true, force: true })
    log.line("[vibe-agent] catalog.empty discovery returned no model")
    expect(linesOf(join(directory, LOG_FILE))).toEqual([
      `${STAMP} [${PID}] [vibe-agent] catalog.empty discovery returned no model`,
    ])
    // A directory that had to be made again is not a write that cannot be made: no note, and
    // the file keeps serving the lines after this one.
    expect(lines.filter((line) => line.includes("log.disabled"))).toEqual([])
  })

  test("two processes appending at the same time lose no line", async () => {
    const directory = own()
    const probe = join(directory, "writer.ts")
    writeFileSync(
      probe,
      [
        `import { LogFile } from ${JSON.stringify(LOG_SOURCE)}`,
        "const [directory, tag] = process.argv.slice(2)",
        "const log = new LogFile({ directory })",
        "for (let index = 0; index < 25; index += 1) log.line(`[vibe-agent] turn.queued ${tag}-${index}`)",
        "",
      ].join("\n"),
      "utf8",
    )
    const exits = ["a", "b"].map(
      (tag) =>
        new Promise<number | null>((resolve) => {
          const child = spawn(process.execPath, [probe, directory, tag], { stdio: "ignore" })
          child.on("exit", (code) => resolve(code))
        }),
    )
    expect(await Promise.all(exits)).toEqual([0, 0])
    const lines = linesOf(join(directory, LOG_FILE))
    expect(lines).toHaveLength(50)
    // Interleaved, so neither process's 25 arrived as a block and none was dropped.
    expect(lines.filter((line) => line.includes(" turn.queued a-"))).toHaveLength(25)
    expect(lines.filter((line) => line.includes(" turn.queued b-"))).toHaveLength(25)
    expect(existsSync(join(directory, LOG_BACKUP))).toBe(false)
  })
})

describe("rotation", () => {
  test("a file past the cap becomes the backup, replacing the one before it", () => {
    const { directory, log } = rig()
    writeFileSync(join(directory, LOG_FILE), "x".repeat(LOG_LIMIT + 1))
    writeFileSync(join(directory, LOG_BACKUP), "the backup before this one")
    log.line("[vibe-agent] discovery.failed no runtime")
    // The old backup is replaced, not appended to, and the live file starts from this line.
    expect(readFileSync(join(directory, LOG_BACKUP), "utf8")).toBe("x".repeat(LOG_LIMIT + 1))
    expect(linesOf(join(directory, LOG_FILE))).toEqual([`${STAMP} [${PID}] [vibe-agent] discovery.failed no runtime`])
  })

  test("the pair is at most two mebibytes: the line that crosses the cap is not rotated", () => {
    const { directory, log } = rig()
    writeFileSync(join(directory, LOG_FILE), "x".repeat(LOG_LIMIT))
    log.line("[vibe-agent] catalog.failed the cache could not be written")
    // Exactly at the cap is not past it, so this line lands in the live file…
    expect(existsSync(join(directory, LOG_BACKUP))).toBe(false)
    expect(readFileSync(join(directory, LOG_FILE), "utf8")).toStartWith("x".repeat(LOG_LIMIT))
    // …and the next one finds it past the cap and rotates first.
    log.line("[vibe-agent] catalog.empty discovery returned no model")
    expect(existsSync(join(directory, LOG_BACKUP))).toBe(true)
    expect(linesOf(join(directory, LOG_FILE))).toEqual([`${STAMP} [${PID}] [vibe-agent] catalog.empty discovery returned no model`])
  })

  test("appending never grows past the cap, across more than one rotation", () => {
    const { directory, log } = rig()
    const line = `[vibe-agent] turn.queued ${"y".repeat(4_000)}`
    const stamped = `${STAMP} [${PID}] ${line}\n`
    // 800 lines of 4 kB rotate the file twice, so the bound is asserted across rotations and
    // not only before the first.
    for (let index = 0; index < 800; index += 1) log.line(line)
    const live = readFileSync(join(directory, LOG_FILE), "utf8")
    const backup = readFileSync(join(directory, LOG_BACKUP), "utf8")
    // Each file holds the cap plus the one line that made it exceed, and never more.
    expect(live.length).toBeLessThanOrEqual(LOG_LIMIT + stamped.length)
    expect(backup.length).toBeLessThanOrEqual(LOG_LIMIT + stamped.length)
    // The last line of the stream is in the live file: rotating must not eat a line.
    expect(live).toEndWith(stamped)
  })
})

describe("a rotation the platform refuses", () => {
  test("the live file stops at 2 MiB and the one line that crosses it", () => {
    const { lines, log, live, notes } = refused()
    // A line's worth below the ceiling: this one lands, and it is the last that can.
    writeFileSync(live, "x".repeat(LOG_CEILING - 8))
    const landing = "[vibe-agent] catalog.empty discovery returned no model"
    const stamped = `${STAMP} [${PID}] ${landing}\n`
    log.line(landing)
    expect(readFileSync(live, "utf8")).toBe("x".repeat(LOG_CEILING - 8) + stamped)
    // Nothing has been refused yet, because a file under the ceiling may still grow to it.
    expect(notes()).toEqual([])

    for (let index = 0; index < 5; index += 1) log.line(`[vibe-agent] turn.queued refused-${index}`)
    // The file the rotation cannot free is not written to any more, at the exact byte it stopped.
    expect(readFileSync(live, "utf8")).toBe("x".repeat(LOG_CEILING - 8) + stamped)
    expect(notes()).toEqual([`[vibe-agent] log.rotation_blocked ${live} ${LOG_CEILING - 8 + stamped.length} bytes`])
    // Five lines, five readings on stderr: the bound costs the file, never the notice.
    expect(lines.filter((line) => line.includes("turn.queued refused-"))).toHaveLength(5)
  })

  test("appends resume when a rotation succeeds, and the note is not repeated", () => {
    const { directory, log, live, notes, release } = refused()
    writeFileSync(live, "x".repeat(LOG_CEILING))
    log.line("[vibe-agent] catalog.failed the cache could not be written")
    expect(readFileSync(live, "utf8")).toBe("x".repeat(LOG_CEILING))
    expect(notes()).toHaveLength(1)

    release()
    log.line("[vibe-agent] catalog.empty discovery returned no model")
    // The file that had grown is the backup, and the live file starts again from this line.
    expect(readFileSync(join(directory, LOG_BACKUP), "utf8")).toBe("x".repeat(LOG_CEILING))
    expect(linesOf(live)).toEqual([`${STAMP} [${PID}] [vibe-agent] catalog.empty discovery returned no model`])
    expect(notes()).toHaveLength(1)
  })

  test("appends resume when another process rotated the file away while this one was refused", () => {
    const { directory, log, live } = refused()
    writeFileSync(live, "x".repeat(LOG_CEILING))
    log.line("[vibe-agent] catalog.failed the cache could not be written")
    expect(readFileSync(live, "utf8")).toBe("x".repeat(LOG_CEILING))

    // A peer that could rotate took the oversized file: nothing here is past the cap any
    // more, so this process's own refused rotation no longer costs the line.
    renameSync(live, join(directory, LOG_BACKUP))
    log.line("[vibe-agent] runtime.placeholder no runtime was found")
    expect(linesOf(live)).toEqual([`${STAMP} [${PID}] [vibe-agent] runtime.placeholder no runtime was found`])
  })
})

describe("the debug stream", () => {
  test("each note is the event and its payload, sanitised and capped at 400 characters", () => {
    const { directory, log } = rig()
    // Words with spaces, so the cap is what bounds this payload rather than the token rule.
    log.debug("park.refused", { why: "word ".repeat(200) })
    const [line] = linesOf(join(directory, LOG_FILE))
    expect(line).toStartWith(`${STAMP} [${PID}] [vibe-agent] park.refused {`)
    // 1000 characters of payload kept down to 400 and one ellipsis, whatever it held.
    const payload = line?.slice(`${STAMP} [${PID}] [vibe-agent] park.refused `.length)
    expect(payload ?? "").toHaveLength(DEBUG_TEXT + 1)
    expect(payload ?? "").toEndWith("…")
    expect(payload ?? "").toStartWith('{"why":"word word ')
  })

  test("a key-shaped token in a payload is redacted, so a note cannot carry a credential", () => {
    const { directory, log } = rig()
    log.debug("tools.received", { note: "A".repeat(40) })
    expect(readFileSync(join(directory, LOG_FILE), "utf8")).toContain(`[vibe-agent] tools.received {"note":"[redacted]"}`)
  })

  test("one activation writes 200 notes, then one line saying how many it dropped", () => {
    const { directory, log } = rig()
    for (let index = 0; index < DEBUG_LINES; index += 1) log.debug("turn.queued", { sessionID: `s${index}` })
    for (let index = 0; index < 3; index += 1) log.debug("turn.queued", { sessionID: `dropped${index}` })
    const lines = linesOf(join(directory, LOG_FILE))
    // Dropped while the activation runs, counted in one line when it ends.
    expect(lines.filter((line) => line.includes("[vibe-agent] turn.queued "))).toHaveLength(DEBUG_LINES)
    expect(lines).toHaveLength(DEBUG_LINES)
    log.dispose()
    expect(linesOf(join(directory, LOG_FILE))).toEqual([
      ...lines,
      `${STAMP} [${PID}] [vibe-agent] debug.suppressed 3`,
    ])
  })

  test("a second dispose writes nothing, and a stream that dropped nothing says nothing", () => {
    const quiet = rig()
    quiet.log.debug("turn.queued", { sessionID: "s1" })
    quiet.log.dispose()
    expect(linesOf(join(quiet.directory, LOG_FILE))).toHaveLength(1)

    const dropped = rig()
    for (let index = 0; index <= DEBUG_LINES; index += 1) dropped.log.debug("turn.queued", { sessionID: `s${index}` })
    dropped.log.dispose()
    dropped.log.dispose()
    expect(
      linesOf(join(dropped.directory, LOG_FILE)).filter((line) => line.includes("debug.suppressed")),
    ).toEqual([`${STAMP} [${PID}] [vibe-agent] debug.suppressed 1`])
  })
})

describe("a file that cannot be written", () => {
  test("it costs one stderr note and the copy, never the line the plugin was writing", () => {
    const { directory, lines, log } = rig()
    // A directory where the file goes: the append fails the way a permission problem or a
    // full disk does, and no case here has to depend on either.
    mkdirSync(join(directory, LOG_FILE))
    log.line("[vibe-agent] runtime.placeholder no runtime was found")
    expect(lines[0]).toBe("[vibe-agent] runtime.placeholder no runtime was found")
    expect(lines[1]).toStartWith("[vibe-agent] log.disabled ")
    expect(lines[1]).toContain("EISDIR")

    // Disabled for the rest of the process: the next line is stderr and nothing else, and
    // the note is not repeated for it.
    log.line("[vibe-agent] catalog.empty discovery returned no model")
    expect(lines).toHaveLength(3)
    expect(lines[2]).toBe("[vibe-agent] catalog.empty discovery returned no model")
  })
})

describe("what a notice writes", () => {
  test("the notifier's line is the same line in stderr and in the file", () => {
    const { directory, lines, log } = rig()
    const notifier = new Notifier({ write: (line) => log.line(line) })
    notifier.notify("warning", "hostTools.disabled no JavaScript runtime")
    expect(lines).toEqual(["[vibe-agent] hostTools.disabled no JavaScript runtime"])
    expect(readFileSync(join(directory, LOG_FILE), "utf8")).toBe(
      `${STAMP} [${PID}] [vibe-agent] hostTools.disabled no JavaScript runtime\n`,
    )
  })

  test("a notice the notifier already accepted is not written again", () => {
    const { directory, log } = rig()
    const notifier = new Notifier({ write: (line) => log.line(line) })
    notifier.notify("warning", "skill.disabled no skill surface")
    notifier.notify("warning", "skill.disabled no skill surface")
    expect(linesOf(join(directory, LOG_FILE))).toHaveLength(1)
  })
})
