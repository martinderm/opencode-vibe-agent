// The desktop app's entrypoint (ARCHITECTURE §3.10, §3.11).
//
// The bundle is a file the app evaluates as CommonJS text, once per window, so the only honest
// test is the app's own: read the file, evaluate it with a `require` that throws, and drive the
// `setup` it exports with a fake window. What is asserted is what the window was asked to show,
// argument for argument, because a toast whose description is `undefined` is a bug the app would
// display as an empty rectangle rather than as a failure.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { PLUGIN_ID } from "../src/config.ts"
import type { Notice } from "../src/notices.ts"

const SOURCE = readFileSync(new URL("../src/gui-experimental.cjs", import.meta.url), "utf8")

/** One tick of the host's own loop: what a `pending` promise that already resolved needs. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** One notice as the server raises it, with only what a case cares about spelled out. */
function notice(overrides: Partial<Notice> = {}): Notice {
  return {
    id: "error-1",
    level: "error",
    title: "Vibe Agent",
    message: "runtime.placeholder no runtime was found",
    at: 1,
    ...overrides,
  }
}

/** What the bundle hands `ctx.client.rpc`: the plugin's definition, as the host reads it. */
interface NoticesDefinition {
  readonly id: string
  readonly methods: { readonly pending: unknown }
  readonly events: { readonly notice: unknown }
}

/** The toast the bundle asks a focused window to show. */
interface ToastAsk {
  readonly title: string
  readonly description: string
  readonly variant: "default" | "error"
  readonly duration: number
}

/** The system notification it sends when no window of the app has focus. */
interface NotificationAsk {
  readonly id: string
  readonly title: string
  readonly message: string
  readonly variant: "default" | "error"
}

/** One client the window was handed, and everything the bundle did with it. */
interface FakeClient {
  readonly rpc: (definition: NoticesDefinition) => {
    readonly pending: () => Promise<{ notices: readonly Notice[] }>
    readonly events: { readonly on: (name: string, handler: () => void) => () => void }
  }
  /** Every definition the bundle asked this client for. */
  readonly definitions: NoticesDefinition[]
  /** Every event name it subscribed to, in order. */
  readonly subscribed: string[]
  /** Every `pending` call this client answered, in order. */
  readonly asked: number
  /** How many times the subscription this client handed out was dropped. */
  readonly dropped: number
  /** Delivers one event on this client's stream, as the bus would. */
  readonly deliver: (data: BundlePayload) => void
}

/** What one window's context is made of, as the bundle touches it. */
interface WindowContext {
  readonly signal: AbortSignal
  readonly client: FakeClient
  readonly toast: { show: (ask: ToastAsk) => { dismiss(): void } }
  readonly attention: { notify: (ask: NotificationAsk) => Promise<{ notification: boolean; sound: boolean }> }
}

/** What the app requires of a GUI bundle's module. */
interface BundleModule {
  exports: { setup?: (ctx: WindowContext) => (() => void) | undefined }
}

/** What a case hands the bus: a notice, or a payload that is deliberately not one. */
type BundlePayload = { readonly [K in keyof Notice]?: Notice[K] | string } | readonly Notice[] | undefined

/**
 * The bundle as the app sees it: evaluated as text with `require` unavailable, then its `setup`
 * handed a window. `pending` is what the case wants the server to answer, per client it is asked
 * on, and `swap` is the host restarting that server under a new client.
 */
function window(
  options: {
    pending?: (call: number) => Promise<{ notices: readonly Notice[] }>
    focused?: boolean
  } = {},
) {
  const module: BundleModule = { exports: {} }
  // The app's contract with a bundle: the text is evaluated with these three names in scope, and
  // `module.exports` is what it assigned. The `require` handed over throws, so a bundle that
  // reached for a module fails the case instead of resolving one.
  new Function("require", "module", "exports", SOURCE)(
    () => {
      throw new Error("a GUI bundle must not require anything")
    },
    module,
    module.exports,
  )
  const toasts: ToastAsk[] = []
  const notifications: NotificationAsk[] = []
  const clients: FakeClient[] = []
  // What the case answers per `pending` call across every client, so a restart's replay is the
  // next answer rather than the same first one.
  let calls = 0
  const controller = new AbortController()
  // SAFETY: a test process has no DOM, and the bundle reads `document.hasFocus()` only; the stub
  // is installed for the window's lifetime and put back by `close`.
  const globals = globalThis as { document?: { hasFocus: () => boolean } }
  const previous = globals.document
  globals.document = { hasFocus: () => options.focused ?? true }

  /** One client, and the record of what the bundle did with it. */
  function make(): FakeClient {
    const definitions: NoticesDefinition[] = []
    const subscribed: string[] = []
    const handlers = new Map<string, (event: { data?: unknown }) => void>()
    let asked = 0
    let dropped = 0
    const client: FakeClient = {
      rpc: (definition) => {
        definitions.push(definition)
        return {
          pending: () => {
            asked += 1
            calls += 1
            return options.pending?.(calls) ?? Promise.resolve({ notices: [] })
          },
          events: {
            on: (name, handler) => {
              subscribed.push(name)
              handlers.set(name, handler)
              return () => {
                dropped += 1
              }
            },
          },
        }
      },
      definitions,
      subscribed,
      get asked() {
        return asked
      },
      get dropped() {
        return dropped
      },
      deliver(data) {
        for (const handler of handlers.values()) handler({ data })
      },
    }
    clients.push(client)
    return client
  }

  let client = make()
  // The client is a getter, as the host's own is: the window reads it per call, and a server
  // restart replaces what that read answers.
  const ctx: WindowContext = {
    signal: controller.signal,
    get client() {
      return client
    },
    toast: {
      show: (toast) => {
        toasts.push(toast)
        return { dismiss: () => {} }
      },
    },
    attention: {
      notify: async (payload) => {
        notifications.push(payload)
        return { notification: true, sound: true }
      },
    },
  }

  const setup = module.exports.setup
  if (setup === undefined) throw new Error("the bundle exports no setup")
  const cleanup = setup(ctx)

  return {
    exports: module.exports,
    toasts,
    notifications,
    clients,
    get client() {
      return client
    },
    get definitions() {
      return clients[0]?.definitions ?? []
    },
    get subscriptions() {
      return clients[0]?.subscribed ?? []
    },
    get unsubscribed() {
      return clients.reduce((total, entry) => total + entry.dropped, 0)
    },
    /** The host disabling or reloading the plugin: the signal aborts before any cleanup runs. */
    abort() {
      controller.abort()
    },
    /** The server restarted: this window gets a new client, and the old one stops delivering. */
    swap() {
      client = make()
      return client
    },
    /** What the bus delivers on the window's live client. */
    deliver(data: BundlePayload) {
      client.deliver(data)
    },
    /** The window goes away: the cleanup runs and the case's document stub leaves with it. */
    close() {
      cleanup?.()
      globals.document = previous
    },
  }
}

describe("the GUI bundle", () => {
  test("it is CommonJS text that exports a setup, and requires nothing", () => {
    // The `require` handed to the evaluator throws: a bundle that reached for a module would fail
    // here, which is the one packaging mistake the app itself reports nowhere.
    const rig = window()
    expect(rig.exports.setup).toBeFunction()
    rig.close()
  })

  test("it asks for the plugin's own rpc, with the contract the server registered", () => {
    const rig = window()
    const definition = rig.definitions[0]
    // The id is inlined (the bundle cannot import it), so this is what keeps the two spellings
    // from drifting: the server's rpc namespace is `PLUGIN_ID` and nothing else.
    expect(definition?.id).toBe(PLUGIN_ID)
    expect(Object.keys(definition?.methods ?? {})).toEqual(["pending"])
    expect(Object.keys(definition?.events ?? {})).toEqual(["notice"])
    expect(rig.subscriptions).toEqual(["notice"])
    rig.close()
  })
})

describe("what the window shows", () => {
  test("an error on a focused window is a toast, argument for argument", () => {
    const rig = window({ focused: true })
    rig.deliver(notice())
    expect(rig.toasts).toEqual([
      {
        title: "Vibe Agent",
        description: "runtime.placeholder no runtime was found",
        variant: "error",
        duration: 20_000,
      },
    ])
    expect(rig.notifications).toEqual([])
    rig.close()
  })

  test("a warning is the neutral tone, because it only costs a guarantee", () => {
    // The window's toast has no `warning`: `error` is for something that failed.
    const rig = window({ focused: true })
    rig.deliver(notice({ id: "warning-1", level: "warning", message: "containment.taskkill kill-on-close is not available" }))
    expect(rig.toasts).toEqual([
      {
        title: "Vibe Agent",
        description: "containment.taskkill kill-on-close is not available",
        variant: "default",
        duration: 8_000,
      },
    ])
    rig.close()
  })

  test("an unfocused window sends a notification instead, and no toast", () => {
    const rig = window({ focused: false })
    rig.deliver(notice())
    expect(rig.toasts).toEqual([])
    expect(rig.notifications).toEqual([
      {
        id: "error-1",
        title: "Vibe Agent",
        message: "runtime.placeholder no runtime was found",
        variant: "error",
      },
    ])
    rig.close()
  })

  test("the replay is shown, and a notice that arrives twice is shown once", async () => {
    // The window starts after activation, so `pending` is the only way the server's log reaches
    // it; the same notice also arrives on the bus, and the host shows one toast per id.
    const rig = window({ pending: async () => ({ notices: [notice()] }) })
    await settled()
    expect(rig.toasts).toHaveLength(1)
    rig.deliver(notice())
    expect(rig.toasts).toHaveLength(1)
    rig.close()
  })

  test("an info notice is the server's log line, and nothing here", () => {
    const rig = window()
    rig.deliver(notice({ id: "info-1", level: "info", message: "runtime.resolved /x/vibe-acp v3.2.0" }))
    expect(rig.toasts).toEqual([])
    expect(rig.notifications).toEqual([])
    rig.close()
  })

  test("a payload that is not a notice is dropped, not shown as undefined", () => {
    const rig = window()
    rig.deliver({ level: "error" })
    rig.deliver(undefined)
    rig.deliver({ ...notice(), at: "yesterday" })
    expect(rig.toasts).toEqual([])
    rig.close()
  })

  test("a server that cannot answer costs the replay, not the subscription", async () => {
    const rig = window({
      pending: async () => {
        throw new Error("the rpc was never registered")
      },
    })
    await settled()
    rig.deliver(notice())
    expect(rig.toasts).toHaveLength(1)
    rig.close()
  })

  test("the cleanup drops the subscription, and nothing is shown afterwards", () => {
    const rig = window()
    const deliver = rig.deliver.bind(rig)
    rig.close()
    expect(rig.unsubscribed).toBe(1)
    deliver(notice())
    expect(rig.toasts).toEqual([])
  })

  test("a window whose signal aborted shows nothing, even before its cleanup runs", async () => {
    // The host aborts the plugin's signal when it is disabled or reloaded, which can happen
    // before the code that owns the subscription reaches its cleanup: a replay that resolves
    // afterwards must land on a window that is already gone.
    const rig = window({ pending: async () => ({ notices: [notice()] }) })
    rig.abort()
    await settled()
    expect(rig.toasts).toEqual([])
    rig.close()
  })
})

describe("a server restart", () => {
  test("the next delivery re-subscribes on the new client and replays its log", async () => {
    // The host replaces `ctx.client` when the server that runs the plugin restarts (gui/core.d.ts,
    // `BaseContext.client`), and the subscription belongs to the client it was made on. Nothing in
    // a window announces the change, so the stream the window is still holding is what notices it:
    // the last frame of the old client moves the subscription, and the replay covers the gap.
    const rig = window({
      pending: async (call) =>
        call === 1 ? { notices: [] } : { notices: [notice({ id: "error-2", message: "discovery.failed stopped" })] },
    })
    await settled()
    const first = rig.client
    expect(first.subscribed).toEqual(["notice"])
    expect(first.asked).toBe(1)

    const second = rig.swap()
    // The stale stream is still the one this window holds, and it is what the restart surfaces:
    // the old client delivers once more, and the bundle moves to the live one.
    first.deliver(notice({ id: "warning-1", level: "warning", message: "containment.taskkill kill-on-close is not available" }))
    await settled()

    expect(first.dropped).toBe(1)
    expect(second.subscribed).toEqual(["notice"])
    expect(second.asked).toBe(1)
    expect(rig.toasts).toEqual([
      {
        title: "Vibe Agent",
        description: "containment.taskkill kill-on-close is not available",
        variant: "default",
        duration: 8_000,
      },
      { title: "Vibe Agent", description: "discovery.failed stopped", variant: "error", duration: 20_000 },
    ])

    // And the live client's stream is what carries a notice from then on.
    second.deliver(notice({ id: "error-3", message: "catalog.empty no models were named" }))
    expect(rig.toasts).toHaveLength(3)
    expect(rig.toasts[2]).toEqual({
      title: "Vibe Agent",
      description: "catalog.empty no models were named",
      variant: "error",
      duration: 20_000,
    })
    rig.close()
    // The cleanup drops the live subscription, not the one it already dropped.
    expect(first.dropped).toBe(1)
    expect(second.dropped).toBe(1)
  })

  test("a replay that repeats across the restart is still shown once", async () => {
    // Both servers replay the same log entry: the id is what the window dedupes by, so the notice
    // it already showed is not shown again in the new client's replay.
    const same = notice({ id: "error-1", message: "discovery.failed stopped" })
    const rig = window({ pending: async () => ({ notices: [same] }) })
    await settled()
    expect(rig.toasts).toHaveLength(1)

    const first = rig.client
    const second = rig.swap()
    // The stale stream's last frame is what moves the subscription to the new client.
    first.deliver(same)
    await settled()
    expect(second.asked).toBe(1)
    expect(rig.toasts).toHaveLength(1)
    rig.close()
  })

  test("a client whose calls reject costs the replay and nothing else", async () => {
    // While the server is unreachable the host hands out a client whose calls all reject. The
    // window keeps the stream it has and asks the next one for the log when it reads a new client.
    const rig = window({
      pending: async (call) => {
        if (call === 2) throw new Error("the server is restarting")
        return { notices: [] }
      },
    })
    const first = rig.client
    const second = rig.swap()
    first.deliver(undefined)
    await settled()
    expect(second.asked).toBe(1)
    rig.deliver(notice())
    expect(rig.toasts).toHaveLength(1)
    rig.close()
  })
})
