// The plugin's TUI entrypoint (D8, ARCHITECTURE §3.10, §3.11, §3.12).
//
// The server part decides every warning and error and has no surface of its own, so it keeps
// them in a log and publishes them over its own rpc (§3.10). This is the surface that shows
// them: one toast at the top of the session, when they happen and — through `pending` — when
// this process starts after they did.
//
// This is also where `vibe-agent.json` is read, for the same reason the server reads it: the
// host hands a server-reported TUI plugin no plugin options at all
// (`packages/tui/src/plugin/context.tsx`, `serverTuiPlugins`), so an entrypoint that judged only
// `options` judged a different runtime than the server had refused. The file is what both parts
// read, and the reading stays even when the server answers: an unreachable server, or a build
// whose rpc registration failed, must not make this process silent.
//
// Both readings share one `Notifier`, so a problem the server already reported is not toasted a
// second time in the surface's own words: the dedupe key is the notice itself, and the wording
// of the one notice both parts can raise comes from `notices.ts`.

import type { Plugin } from "@opencode/plugin/tui"
import type { PluginOptions } from "@opencode/plugin"
import { PLUGIN_ID } from "./config.ts"
import { LogFile } from "./log.ts"
import {
  NOTICE_EVENT_TYPE,
  NOTICE_TITLE,
  NOTICES_RPC,
  isNotice,
  runtimePlaceholder,
  type NoticeLevel,
  type PendingOutput,
} from "./notices.ts"
import { Notifier, type ToastOptions } from "./notify.ts"
import { binarySetting, readSettings, resolveOptions, settingsPath, settingsWarning } from "./settings.ts"
import { resolveRuntime, type LocateOptions, type RuntimeResolution, type VersionProbe } from "./runtime/locate.ts"

export interface StartupToast {
  readonly title: string
  readonly message: string
}

/** One thing the TUI says at startup, at the level it says it at. */
export interface StartupNotice {
  readonly level: NoticeLevel
  readonly message: string
}

/** What the entrypoint reads besides the environment: the file and the probe, injectable. */
export interface StartupOptions extends LocateOptions {
  /** The settings file to read; the environment's own by default. */
  readonly settings?: string
  /** The `--version` probe; injectable so a test spawns nothing, as `resolveRuntime` takes it. */
  readonly run?: VersionProbe
  readonly probeTimeoutMs?: number
}

/**
 * The two host APIs this entry reads, narrower than the host's own types on purpose: a fake
 * that answers `pending` and hands back a handler is the whole rig a test needs, and nothing
 * here depends on the rest of a TUI context.
 */
export interface NoticeHost {
  /** `ctx.ui.toast`: the one surface a TUI plugin has (§3.10). */
  readonly ui: { readonly toast: { readonly show: (toast: ToastOptions) => void } }
  /** `ctx.client.rpc`: the plugin's `pending` method, over the host's own client. */
  readonly client: {
    readonly rpc: (definition: typeof NOTICES_RPC) => {
      readonly pending: () => Promise<PendingOutput>
    }
  }
  /** `ctx.data.on`: the bus the `rpc.*` events arrive on. */
  readonly data: {
    readonly on: (
      type: typeof NOTICE_EVENT_TYPE,
      handler: (event: { readonly data?: unknown }) => void,
    ) => () => void
  }
}

/**
 * The runtime notice, or `undefined` when a usable runtime resolved. One function, so every
 * surface words the same failure the same way: the wording itself is `runtimePlaceholder`, which
 * the server part raises too (§3.10).
 */
function runtimeNotice(resolved: RuntimeResolution): StartupNotice | undefined {
  if (resolved.runtime !== undefined) return undefined
  return { level: "error", message: runtimePlaceholder(resolved.error) }
}

/**
 * What one TUI startup says, in order: what the settings file had to ignore, what an option
 * this part cannot honour cost, then the runtime. This runs the same `resolveRuntime`
 * activation runs — a second read of the same facts, not a second copy of the rule — and one
 * bounded `--version` spawn at startup.
 */
export async function startupNotices(options: PluginOptions, locate: StartupOptions = {}): Promise<StartupNotice[]> {
  const path = locate.settings ?? settingsPath(locate.env, locate.home)
  const file = readSettings(path)
  const notices: StartupNotice[] = []
  const ignored = settingsWarning(path, file)
  if (ignored !== undefined) notices.push({ level: "warning", message: ignored })
  const merged = resolveOptions({ pluginOptions: options, file, path })
  for (const message of merged.warnings) notices.push({ level: "warning", message })
  const binary = binarySetting(merged.settings.binary)
  const resolved = await resolveRuntime(binary === undefined ? locate : { ...locate, binary })
  const failure = runtimeNotice(resolved)
  if (failure !== undefined) notices.push(failure)
  return notices
}

/**
 * What one TUI startup says about the runtime alone, or `undefined` when there is nothing to
 * say. Kept apart from `startupNotices` so a caller with no settings file in hand reads the
 * same sentence without reading one.
 */
export async function startupToast(
  options: PluginOptions,
  locate: StartupOptions = {},
): Promise<StartupToast | undefined> {
  const binary = binarySetting(options.binary)
  const resolved = await resolveRuntime(binary === undefined ? locate : { ...locate, binary })
  const notice = runtimeNotice(resolved)
  return notice === undefined ? undefined : { title: NOTICE_TITLE, message: notice.message }
}

/**
 * Shows every notice the server part has raised, now and as it raises them, and answers the way
 * to stop.
 *
 * The subscription comes first, so a notice raised while `pending` is being answered is not
 * lost; the replay after it is what that subscription cannot cover, and the notifier's dedupe is
 * what keeps the overlap from arriving twice. A host that cannot answer — an older build, a
 * failed registration, a server that went away — costs the replay and not the surface.
 */
export async function followNotices(notifier: Notifier, host: NoticeHost): Promise<() => void> {
  let stop = () => {}
  try {
    stop = host.data.on(NOTICE_EVENT_TYPE, (event) => {
      if (isNotice(event.data)) notifier.show(event.data)
    })
    const answered = await host.client.rpc(NOTICES_RPC).pending()
    for (const entry of answered.notices) if (isNotice(entry)) notifier.show(entry)
  } catch {
    // The surface this process has is the toast below (§2.4): nothing to report, and nothing
    // to fail a startup for.
  }
  return stop
}

/**
 * One TUI startup: the surface, the server's notices, and this process's own reading of the
 * same facts, all through one notifier. Returns the cleanup the host runs when the plugin goes
 * away.
 *
 * The notifier writes the plugin's own log file as well as stderr (§3.11): what this process
 * raises on its own — a runtime it could not resolve while no server answered — is the notice a
 * report needs most, and a line that only reached this process's stderr is a line the host did
 * not record. What the server already raised arrives through `show`, which writes nothing.
 */
export async function startupSurface(
  host: NoticeHost,
  options: PluginOptions,
  locate: StartupOptions = {},
): Promise<() => void> {
  const log = new LogFile()
  const notifier = new Notifier({ surface: { show: (toast) => host.ui.toast.show(toast) }, write: (line) => log.line(line) })
  const stop = await followNotices(notifier, host)
  for (const notice of await startupNotices(options, locate)) notifier.notify(notice.level, notice.message)
  return stop
}

// Written against `Definition` rather than through `Plugin.define`, which only returns its
// argument: the package's TUI entry re-exports Solid helpers, and their `solid-js` peer exists
// only inside the host, so importing it here would make this module demand the host's
// dependencies.
const plugin: Plugin.Definition = {
  id: PLUGIN_ID,
  setup: ({ ui, options, client, data }) => startupSurface({ ui, client, data }, options),
}

export default plugin
