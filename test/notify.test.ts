// Every warning and error this plugin raises says one thing twice (ARCHITECTURE §3.11): a line
// in the host's log, which is what a support report starts from and the only reading that
// survives a TUI that was not running, and a toast on the surface that can show one. A repeat
// is dropped, because a discovery that fails on every request would otherwise bury the log it
// is meant to be read in.
//
// The third reading is the sink: the notice as it was accepted, which is what the server part
// keeps in its log and emits to the TUI and the desktop app (§3.10). The toast shape asserted
// here is the one OpenCode's own toast takes (`@opencode/plugin/dist/tui/context.d.ts`,
// `ToastOptions`): a title, the message, a variant from that union and a duration.

import { describe, expect, test } from "bun:test"
import { NOTICE_SEEN_LIMIT, NOTICE_TITLE, notice, type Notice, type NoticeLevel } from "../src/notices.ts"
import { Notifier, type ToastOptions } from "../src/notify.ts"

/** One notifier and every reading it produces, so a case can assert them together. */
function rig(surface?: { show: (options: ToastOptions) => void }) {
  const lines: string[] = []
  const shown: ToastOptions[] = []
  const sunk: Notice[] = []
  const recording = surface ?? { show: (options: ToastOptions) => shown.push(options) }
  return {
    lines,
    shown,
    sunk,
    notifier: new Notifier({
      surface: recording,
      write: (line) => lines.push(line),
      sink: (entry) => sunk.push(entry),
    }),
  }
}

describe("one notice", () => {
  test("it logs the message under the plugin's own marker", () => {
    const { lines, notifier } = rig()
    expect(notifier.notify("warning", "hostTools.disabled no JavaScript runtime")).toBe(true)
    expect(lines).toEqual(["[vibe-agent] hostTools.disabled no JavaScript runtime"])
  })

  test("it reaches the surface as the toast the host takes", () => {
    const { shown, notifier } = rig()
    notifier.notify("error", "runtime.placeholder no runtime found")
    expect(shown).toEqual([
      {
        title: NOTICE_TITLE,
        message: "runtime.placeholder no runtime found",
        variant: "error",
        duration: 20_000,
      },
    ])
  })

  test("a warning is a warning toast, and it stays up long enough to read", () => {
    const { shown, notifier } = rig()
    notifier.notify("warning", "containment.taskkill kill-on-close is not available")
    expect(shown[0]?.variant).toBe("warning")
    expect(shown[0]?.duration).toBe(8_000)
  })

  test("an info notice is a log line only", () => {
    // Nothing is wrong, so there is nothing to interrupt a session for. The level exists so a
    // caller does not have to choose between silence and a lie.
    const { lines, shown, sunk, notifier } = rig()
    expect(notifier.notify("info", "runtime.resolved /usr/local/bin/vibe-acp v3.2.0")).toBe(true)
    expect(lines).toHaveLength(1)
    expect(shown).toEqual([])
    // The sink still sees it: the server's log is what `pending` replays, and a surface that
    // starts later is entitled to know which runtime this process ended up on.
    expect(sunk.map((entry) => entry.level)).toEqual(["info"])
  })

  test("the log line says what the surfaced message cannot", () => {
    // A notice's surfaced sentence is prose a user acts on; its log line carries the event code
    // a report is grepped by. One accepted notice, two readings, and the dedupe key is the
    // sentence both surfaces show.
    const { lines, shown, sunk, notifier } = rig()
    notifier.notify("error", "vibe-agent: no runtime was found", { line: "runtime.placeholder vibe-agent: no runtime was found" })
    expect(lines).toEqual(["[vibe-agent] runtime.placeholder vibe-agent: no runtime was found"])
    expect(shown[0]?.message).toBe("vibe-agent: no runtime was found")
    expect(sunk[0]?.message).toBe("vibe-agent: no runtime was found")
  })
})

describe("the sink", () => {
  test("it is called once per accepted notice, after the log line", () => {
    const order: string[] = []
    const notifier = new Notifier({
      write: (line) => order.push(`log ${line}`),
      sink: (entry) => order.push(`sink ${entry.message}`),
    })
    notifier.notify("warning", "catalog.empty discovery returned no models")
    expect(order).toEqual([
      "log [vibe-agent] catalog.empty discovery returned no models",
      "sink catalog.empty discovery returned no models",
    ])
  })

  test("it receives the notice the surfaces are keyed by", () => {
    const { sunk, notifier } = rig()
    notifier.notify("error", "discovery.failed stopped by the child")
    expect(sunk).toHaveLength(1)
    expect(sunk[0]).toMatchObject({
      level: "error",
      title: NOTICE_TITLE,
      message: "discovery.failed stopped by the child",
    })
    expect(Number.isFinite(sunk[0]?.at)).toBe(true)
  })

  test("a repeat is not handed to the sink", () => {
    const { lines, sunk, notifier } = rig()
    notifier.notify("error", "discovery.failed stopped by the child")
    notifier.notify("error", "discovery.failed stopped by the child")
    expect(lines).toHaveLength(1)
    expect(sunk).toHaveLength(1)
  })

  test("the same message at another level is a different notice", () => {
    // The level is part of what a notice says: an error promoted from a warning once the retry
    // is gone must not disappear into the earlier warning's dedup.
    const { shown, sunk, notifier } = rig()
    const levels: readonly NoticeLevel[] = ["warning", "error"]
    for (const level of levels) notifier.notify(level, "catalog.empty discovery returned no models")
    expect(shown.map((toast) => toast.variant)).toEqual(["warning", "error"])
    expect(sunk.map((entry) => entry.level)).toEqual(["warning", "error"])
  })

  test("the keys it remembers are bounded at 256, oldest first", () => {
    // An activation lives as long as OpenCode's process does. The set that answers "seen" is
    // bounded, so a re-rendered turn that raises a fresh sentence every time cannot grow it
    // without limit; the 257th key is what frees the first, and only then is that one news.
    const { lines, notifier } = rig()
    for (let index = 0; index < NOTICE_SEEN_LIMIT; index += 1) notifier.notify("warning", `catalog.failed ${index}`)
    expect(notifier.notify("warning", "catalog.failed 0")).toBe(false)
    expect(notifier.notify("warning", "catalog.empty one more")).toBe(true)
    expect(notifier.notify("warning", "catalog.failed 0")).toBe(true)
    // One line per accepted notice: the repeat in the middle wrote nothing.
    expect(lines).toHaveLength(NOTICE_SEEN_LIMIT + 2)
  })

  test("a level and a message cannot forge another notice's key", () => {
    // `warning` + " a" and `warning a` are the same string under a plain concatenation.
    const { shown, notifier } = rig()
    notifier.notify("warning", "a")
    notifier.notify("warning", "a")
    expect(shown).toHaveLength(1)
  })
})

describe("a surface that fails", () => {
  test("it costs the log line nothing", () => {
    // A TUI that was disposed under a notice must not turn a warning into an exception in the
    // code that raised it (§2.4: a notice is not worth failing a turn for).
    const { lines, notifier } = rig({
      show: () => {
        throw new Error("the renderer is gone")
      },
    })
    expect(notifier.notify("error", "runtime.placeholder no runtime found")).toBe(true)
    expect(lines).toEqual(["[vibe-agent] runtime.placeholder no runtime found"])
  })

  test("a sink that throws costs the log line and the toast nothing either", () => {
    const lines: string[] = []
    const shown: ToastOptions[] = []
    const notifier = new Notifier({
      write: (line) => lines.push(line),
      sink: () => {
        throw new Error("the rpc registration is gone")
      },
      surface: { show: (options) => shown.push(options) },
    })
    expect(notifier.notify("warning", "hostTools.disabled no JavaScript runtime")).toBe(true)
    expect(lines).toHaveLength(1)
    expect(shown).toHaveLength(1)
  })
})

describe("a notice another process already wrote", () => {
  test("it is shown, and not logged or emitted again", () => {
    // The server wrote the line and put it in its own log; a surface that replays it has
    // nothing to add to either.
    const { lines, shown, sunk, notifier } = rig()
    notifier.show(notice("error", "runtime.placeholder no runtime found", 7))
    expect(lines).toEqual([])
    expect(sunk).toEqual([])
    expect(shown).toEqual([
      {
        title: NOTICE_TITLE,
        message: "runtime.placeholder no runtime found",
        variant: "error",
        duration: 20_000,
      },
    ])
  })

  test("the same problem is not shown twice, whatever raised it first", () => {
    // A surface computes its own startup notices and replays the server's, and both describe
    // the same failure. The dedupe key is the notice itself, so the second reading of one
    // problem is dropped instead of toasting it again in different words.
    const { shown, notifier } = rig()
    notifier.notify("error", "vibe-agent: no runtime was found")
    notifier.show(notice("error", "vibe-agent: no runtime was found", 1))
    expect(shown).toHaveLength(1)
  })

  test("an info notice is not shown", () => {
    const { shown, notifier } = rig()
    notifier.show(notice("info", "runtime.resolved /usr/local/bin/vibe-acp v3.2.0", 1))
    expect(shown).toEqual([])
  })
})
