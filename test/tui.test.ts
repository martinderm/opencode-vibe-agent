// The TUI entrypoint's one sentence (D8). The toast is the only place a user learns
// about a missing or too-old runtime without selecting a model first, and the server
// part has no surface that could say it.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginOptions } from "@opencode/plugin"
import { LOG_FILE, logDirectory } from "../src/log.ts"
import type { Notice } from "../src/notices.ts"
import type { ToastOptions } from "../src/notify.ts"
import { startupNotices, startupSurface, startupToast, type NoticeHost, type StartupOptions } from "../src/tui.ts"

describe("the TUI startup toast", () => {
  test("a missing runtime says so, and carries the install command", async () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-tui-home-"))
    try {
      const toast = await startupToast({}, { env: { PATH: "" }, home })
      expect(toast?.title).toBe("Vibe Agent")
      expect(toast?.message).toContain("uv tool install mistral-vibe")
      expect(toast?.message).toContain("VIBE_ACP_PATH")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("a runtime below the floor says so, and the configured binary is the one judged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-tui-bin-"))
    try {
      const exe = join(dir, "vibe-acp.exe")
      writeFileSync(exe, "", "utf8")
      const toast = await startupToast({ binary: exe }, { env: {}, home: tmpdir(), run: async () => "vibe-acp 3.1.4\r\n" })
      expect(toast?.message).toContain("3.1.4")
      expect(toast?.message).toContain("uv tool upgrade mistral-vibe")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a runtime at the floor says nothing at all", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-tui-ok-"))
    try {
      const exe = join(dir, "vibe-acp.exe")
      writeFileSync(exe, "", "utf8")
      expect(await startupToast({ binary: exe }, { env: {}, home: tmpdir(), run: async () => "vibe-acp 3.2.0\r\n" })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("what the TUI entry shows at startup", () => {
  interface Rig {
    readonly directory: string
    readonly exe: string
    readonly settings: string
  }

  /**
   * One temp directory, one stub `vibe-acp`, one settings file, disposed whatever the case
   * does. `file` receives the stub's path and returns the settings file's text, because most
   * cases point the file at it and one case has to write a value that is not a setting.
   */
  async function withRig(file: (exe: string) => string, body: (rig: Rig) => Promise<void>): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), "vibe-tui-notices-"))
    try {
      const exe = join(directory, "vibe-acp.exe")
      writeFileSync(exe, "", "utf8")
      const settings = join(directory, "vibe-agent.json")
      writeFileSync(settings, file(exe), "utf8")
      await body({ directory, exe, settings })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  /** What the entry says about one probe answer, with the file and the environment injected. */
  function notices(rig: Rig, options: PluginOptions, version: string) {
    return startupNotices(options, {
      env: {},
      home: tmpdir(),
      settings: rig.settings,
      run: async () => `vibe-acp ${version}

`,
    })
  }

  test("a good runtime and a clean file say nothing at all", async () => {
    await withRig(
      (exe) => JSON.stringify({ binary: exe }),
      async (rig) => {
        expect(await notices(rig, {}, "3.2.0")).toEqual([])
      },
    )
  })

  test("the file's `binary` is the one judged, not the option OpenCode passed", async () => {
    // The host hands a server-reported TUI entry no plugin options at all, so a toast that
    // read only `options` judged a different runtime than the one the server refused. The
    // file is what both parts read, and it wins.
    await withRig(
      (exe) => JSON.stringify({ binary: exe }),
      async (rig) => {
        const shown = await notices(rig, { binary: join(rig.directory, "nowhere", "vibe-acp") }, "3.1.9")
        expect(shown).toHaveLength(1)
        expect(shown[0]?.level).toBe("error")
        expect(shown[0]?.message).toContain("3.1.9")
        expect(shown[0]?.message).toContain("uv tool upgrade mistral-vibe")
      },
    )
  })

  test("a file it had to ignore is one warning naming that file", async () => {
    await withRig(
      (exe) => JSON.stringify({ binary: exe, prestart: "yes" }),
      async (rig) => {
        const shown = await notices(rig, {}, "3.2.0")
        expect(shown).toHaveLength(1)
        expect(shown[0]?.level).toBe("warning")
        expect(shown[0]?.message).toContain(rig.settings)
        expect(shown[0]?.message).toContain('"prestart"')
      },
    )
  })

  test("a file-only option passed through OpenCode's options is named as ignored", async () => {
    await withRig(
      (exe) => JSON.stringify({ binary: exe }),
      async (rig) => {
        const shown = await notices(rig, { containment: "taskkill" }, "3.2.0")
        expect(shown.map((notice) => notice.message)).toEqual([
          `vibe-agent: the plugin option "containment" is ignored: it is read only from ${rig.settings}`,
        ])
      },
    )
  })
})
// The surface reads two things the server also reads — the event and the log — so the rig below
// is a host that answers `pending` and a bus that delivers, and nothing else. One stub runtime and
// one settings file serve every case: a case that wants a broken runtime says so with the version
// its probe answers, which is the same switch the server judges.
describe("the notices the TUI shows", () => {
  const directory = mkdtempSync(join(tmpdir(), "vibe-tui-surface-"))
  const exe = join(directory, "vibe-acp.exe")
  const settings = join(directory, "vibe-agent.json")
  writeFileSync(exe, "", "utf8")
  writeFileSync(settings, JSON.stringify({ binary: exe }), "utf8")

  /** What the entry is told about the machine: a stub runtime, and a probe that answers `version`. */
  function locate(version = "3.2.0"): StartupOptions {
    return { env: {}, home: tmpdir(), settings, run: async () => `vibe-acp ${version}\r\n` }
  }

  /**
   * The host this entry talks to, and everything it showed. `pending` is a value the case
   * chooses, so a case can be a server that answers, one that refuses, or one that never will.
   */
  function surface(options: {
    pending?: () => Promise<{ notices: readonly Notice[] }>
    version?: string
  }) {
    const shown: ToastOptions[] = []
    const subscribed: string[] = []
    // What this entry asked the host for, in the order it asked: the subscription has to come
    // before the replay, or a notice raised while `pending` is being answered is lost.
    const order: string[] = []
    const handlers = new Map<string, (event: { data?: unknown }) => void>()
    let stopped = 0
    const host: NoticeHost = {
      ui: { toast: { show: (toast) => shown.push(toast) } },
      client: {
        rpc: () => ({
          pending: () => {
            order.push("pending")
            return options.pending?.() ?? Promise.resolve({ notices: [] })
          },
        }),
      },
      data: {
        on: (type, handler) => {
          order.push("subscribe")
          subscribed.push(type)
          handlers.set(type, handler)
          return () => {
            stopped += 1
          }
        },
      },
    }
    return {
      shown,
      subscribed,
      order,
      get stopped() {
        return stopped
      },
      /** What the bus delivers: an event as the host shapes it, with unvalidated data. */
      deliver(data: Partial<Notice> | readonly Notice[] | undefined) {
        for (const handler of handlers.values()) handler({ data })
      },
      start: () => startupSurface(host, {}, locate(options.version)),
    }
  }

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  test("it subscribes to the plugin's own event, and shows one that arrives on it", async () => {
    const rig = surface({})
    await rig.start()
    expect(rig.subscribed).toEqual(["rpc.opencode-vibe-agent.notice"])
    rig.deliver({ id: "error-1", level: "error", title: "Vibe Agent", message: "discovery.failed stopped", at: 1 })
    expect(rig.shown).toEqual([
      { title: "Vibe Agent", message: "discovery.failed stopped", variant: "error", duration: 20_000 },
    ])
  })

  test("it subscribes before it asks for the replay, so a notice raised meanwhile is shown once", async () => {
    // `pending` is answered over the same bus the events arrive on: a server that raises its
    // first notice while this process is waiting for the log would lose it if the subscription
    // came after the replay, and show it twice if the replay did not dedupe.
    let answer: (value: { notices: readonly Notice[] }) => void = () => {}
    const held = new Promise<{ notices: readonly Notice[] }>((resolve) => {
      answer = resolve
    })
    const rig = surface({ pending: () => held })
    const started = rig.start()
    expect(rig.order).toEqual(["subscribe", "pending"])

    const raised = { id: "error-1", level: "error" as const, title: "Vibe Agent", message: "discovery.failed stopped", at: 1 }
    rig.deliver(raised)
    // The replay answers with the same notice the event carried: one problem, one toast.
    answer({ notices: [raised] })
    await started
    expect(rig.shown).toEqual([{ title: "Vibe Agent", message: "discovery.failed stopped", variant: "error", duration: 20_000 }])
  })

  test("the replay shows what the server raised before this process started", async () => {
    // A TUI started after activation cannot have heard the event, so `pending` is the only way
    // the settings warning and the runtime line reach it.
    const rig = surface({
      pending: async () => ({
        notices: [
          {
            id: "warning-1",
            level: "warning",
            title: "Vibe Agent",
            message: `vibe-agent: the plugin option "containment" is ignored: it is read only from ${settings}`,
            at: 1,
          },
        ],
      }),
    })
    await rig.start()
    expect(rig.shown.map((toast) => toast.variant)).toEqual(["warning"])
    expect(rig.shown[0]?.message).toContain(settings)
  })

  test("the same problem is not toasted twice, whatever raised it first", async () => {
    // Both readings of one missing runtime: the server's, replayed from its log, and this
    // process's own probe. One sentence, one toast — a second one would arrive in different
    // words and read as two problems.
    const [raised] = await startupNotices({}, locate("3.1.9"))
    expect(raised?.level).toBe("error")
    const rig = surface({
      version: "3.1.9",
      pending: async () => ({ notices: [{ id: "error-1", level: "error", title: "Vibe Agent", message: raised?.message ?? "", at: 1 }] }),
    })
    await rig.start()
    expect(rig.shown).toHaveLength(1)
    expect(rig.shown[0]?.message).toContain("uv tool upgrade mistral-vibe")
  })

  test("a server that cannot answer costs the replay, not this process's own reading", async () => {
    const rig = surface({
      version: "3.1.9",
      pending: async () => {
        throw new Error("the rpc was never registered")
      },
    })
    await rig.start()
    expect(rig.shown).toHaveLength(1)
    expect(rig.shown[0]?.message).toContain("uv tool upgrade mistral-vibe")
  })

  test("the line it raises is in the plugin's own log file, stamped with this process", async () => {
    // §3.11: the file is where a report is read from, and this entrypoint writes it too. A
    // runtime this process cannot resolve while no server answered is exactly the notice a
    // report needs, and stderr alone loses it.
    const file = join(logDirectory(), LOG_FILE)
    rmSync(file, { force: true })
    const rig = surface({
      version: "3.1.9",
      pending: async () => {
        throw new Error("the rpc was never registered")
      },
    })
    await rig.start()
    const [line] = readFileSync(file, "utf8").split("\n").slice(0, -1)
    const [stamp, pid, ...rest] = (line ?? "").split(" ")
    const text = stamp ?? ""
    expect(new Date(text).toISOString()).toBe(text)
    expect(pid).toBe(`[${process.pid}]`)
    expect(rest.join(" ")).toContain("reports version 3.1.9")
  })

  test("an event that is not a notice is dropped, not shown as undefined", async () => {
    const rig = surface({})
    await rig.start()
    rig.deliver({ level: "error" })
    rig.deliver(undefined)
    rig.deliver([])
    expect(rig.shown).toEqual([])
  })

  test("an info notice is the server's log line, and not a toast here", async () => {
    const rig = surface({
      pending: async () => ({
        notices: [
          { id: "info-1", level: "info", title: "Vibe Agent", message: "runtime.resolved /x/vibe-acp v3.2.0", at: 1 },
        ],
      }),
    })
    await rig.start()
    expect(rig.shown).toEqual([])
  })

  test("the cleanup this entry answers stops the subscription", async () => {
    const rig = surface({})
    const stop = await rig.start()
    expect(rig.stopped).toBe(0)
    stop()
    expect(rig.stopped).toBe(1)
  })
})
