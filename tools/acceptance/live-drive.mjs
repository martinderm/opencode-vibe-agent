// A live OpenCode server driven through its HTTP API by a scenario module.
//
// `live-session.mjs` posts exactly one prompt and watches it. The 0.3.0 live run needs
// several prompts, mid-turn steers, commands, permission replies, a server restart and a
// second server with different plugin options in one lifetime, so this rig keeps the same
// boot (isolated XDG home, copied plugin, tap for the plugin's `[vibe-agent]` notes) and
// hands a scenario module a context of helpers instead of a fixed prompt.
//
//   node tools/acceptance/live-drive.mjs --plugin-root <worktree> \
//     --vibe-acp <vibe-acp.exe> --opencode <opencode.exe> \
//     --model vibe-agent/<id>#<variant> --child-model <provider>/<model>[#variant] \
//     --scenario <file.mjs> --phase <name> --out <dir> [--port 4790] \
//     [--work <dir>] [--prestart on|off] [--host-tools auto|off|a,b] \
//     [--utility-model <provider>/<model>] [--reuse-plugin <copy>] [--deadline-ms n] \
//     [--config-extra <file.json>]
//
// The scenario module default-exports `async function (ctx)`. `ctx.phase` is the
// `--phase` value. Every observation the scenario records lands in `<run>/observations.json`;
// the transcript of every session, the plugin notes, the server log and the OpenCode log
// land beside it. Nothing is written into --plugin-root.
//
// The model budget is the owner's binding rule, copied from live-session.mjs. There is no
// override flag.

import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const WIN = (value) => String(value).replaceAll("\\", "/")
const ts = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "")
const now = () => new Date().toISOString()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ANY_VARIANT = "*"
const ALLOWED_MODELS = {
  session: {
    ids: new Map([["vibe-agent/deepseek-v4-1-flash-1017", new Set(["high", "max", "xhigh"])]]),
    variantRequired: true,
  },
  child: {
    ids: new Map([
      ["claude-agent/haiku", new Set(["low", "medium"])],
      ["claude-agent/claude-haiku-4-5-20251001", new Set(["low", "medium"])],
      ["vibe-agent/deepseek-v4-1-flash-1017", new Set(["low", "medium"])],
      ["opencode/fireworks-ai/auto", new Set(["high"])],
      ["fireworks-ai/auto", new Set(["high"])],
      ["openrouter/baidu/ernie-5.5-flash-preview:free", new Set([ANY_VARIANT])],
      ["opencode/deepseek-v4.1-flash-free", new Set([ANY_VARIANT])],
      ["opencode/mimo-v2.6-flash-free", new Set([ANY_VARIANT])],
    ]),
  },
}

class ModelBudgetRefused extends Error {}

function parseModel(spec) {
  const [withProvider, ...variantParts] = String(spec).split("#")
  const variant = variantParts.length > 0 ? variantParts.join("#") : undefined
  const slash = withProvider.indexOf("/")
  if (slash < 1 || slash === withProvider.length - 1) throw new ModelBudgetRefused(`"${spec}" is not provider/model[#variant]`)
  const model = {
    providerID: withProvider.slice(0, slash),
    id: withProvider.slice(slash + 1),
    key: withProvider,
  }
  if (variant !== undefined) model.variant = variant
  return model
}

function modelRef(model) {
  return `${model.key}${model.variant === undefined ? "" : "#" + model.variant}`
}

function assertModelBudget(role, spec) {
  const model = parseModel(spec)
  const variants = ALLOWED_MODELS[role].ids.get(model.key)
  const allowed = [...ALLOWED_MODELS[role].ids].map(([id, set]) => `${id}${set.has(ANY_VARIANT) ? "" : `#${[...set].join("|")}`}`).join(", ")
  if (variants === undefined) {
    throw new ModelBudgetRefused(`MODEL BUDGET REFUSED: ${role} model "${spec}" is not allowed. Allowed: ${allowed}`)
  }
  if (role === "session" && model.variant === undefined) {
    throw new ModelBudgetRefused(`MODEL BUDGET REFUSED: the session model must name a variant ("${spec}#high")`)
  }
  if (!variants.has(ANY_VARIANT) && (model.variant === undefined || !variants.has(model.variant))) {
    throw new ModelBudgetRefused(`MODEL BUDGET REFUSED: ${role} model "${spec}" is not allowed. Allowed: ${allowed}`)
  }
  return model
}

function parseArgs(argv) {
  const args = {}
  const next = () => {
    const value = argv.shift()
    if (value === undefined) throw new Error("a flag is missing its value")
    return value
  }
  while (argv.length > 0) {
    const flag = argv.shift()
    switch (flag) {
      case "--plugin-root": args.pluginRoot = next(); break
      case "--vibe-acp": args.vibeAcp = next(); break
      case "--opencode": args.opencode = next(); break
      case "--model": args.model = next(); break
      case "--child-model": args.childModel = next(); break
      case "--scenario": args.scenario = next(); break
      case "--phase": args.phase = next(); break
      case "--out": args.out = next(); break
      case "--port": args.port = Number(next()); break
      case "--deadline-ms": args.deadlineMs = Number(next()); break
      case "--work": args.work = next(); break
      case "--prestart": args.prestart = next(); break
      case "--host-tools": args.hostTools = next(); break
      case "--utility-model": args.utilityModel = next(); break
      case "--reuse-plugin": args.reusePlugin = next(); break
      case "--permission-rules": args.permissionRules = next(); break
      case "--agent-mode": args.agentMode = next(); break
      case "--config-extra": args.configExtra = next(); break
      default: throw new Error(`unknown flag: ${flag}`)
    }
  }
  for (const key of ["pluginRoot", "vibeAcp", "opencode", "model", "scenario", "out"]) {
    if (!args[key]) throw new Error(`--${key} is required`)
  }
  args.childModel ??= "opencode/deepseek-v4.1-flash-free"
  args.utilityModel ??= "opencode/deepseek-v4.1-flash-free"
  args.phase ??= "main"
  args.prestart ??= "on"
  return args
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

async function portFree(port) {
  return await new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, "127.0.0.1")
  })
}

async function pickPort(preferred) {
  if (preferred && (await portFree(preferred))) return preferred
  const base = preferred ?? 4790
  for (let offset = 0; offset < 40; offset += 1) {
    const candidate = base + offset
    if (await portFree(candidate)) return candidate
  }
  throw new Error(`no free port near ${base}`)
}

function makeApi(port, password) {
  const base = `http://127.0.0.1:${port}/api`
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  return async function api(method, route, body, timeoutMs = 60000) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const request = {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        signal: controller.signal,
      }
      if (body !== undefined) request.body = JSON.stringify(body)
      const response = await fetch(base + route, request)
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        json = { raw: text }
      }
      return { status: response.status, json }
    } catch (error) {
      return { status: 0, json: { error: String(error?.message ?? error) } }
    } finally {
      clearTimeout(timer)
    }
  }
}

function writeTap(tapDir, pluginDir) {
  const entry = path.join(pluginDir, "src", "plugin.ts")
  writeJson(path.join(tapDir, "package.json"), {
    name: "vibe-agent-stderr-tap",
    private: true,
    type: "module",
    exports: { ".": "./src/wrapper.ts" },
  })
  fs.mkdirSync(path.join(tapDir, "src"), { recursive: true })
  fs.writeFileSync(
    path.join(tapDir, "src", "wrapper.ts"),
    [
      'import fs from "node:fs"',
      "",
      "const target = process.env.VIBE_AGENT_STDERR_LOG",
      "if (target) {",
      "  const write = (text: string) => {",
      "    try { fs.appendFileSync(target, text + \"\\n\") } catch { /* the log is evidence, never a failure */ }",
      "  }",
      "  const original = console.error.bind(console)",
      "  console.error = ((...args: unknown[]) => {",
      '    write(args.map((value) => (typeof value === "string" ? value : String(value))).join(" "))',
      "    original(...args)",
      "  }) as typeof console.error",
      "}",
      "",
      `const plugin = await import(${JSON.stringify(new URL(`file:///${WIN(entry)}`).href)})`,
      "export default plugin.default",
      "",
    ].join("\n"),
  )
}

function psJson(script) {
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", windowsHide: true, timeout: 20000 },
    ).trim()
    if (out.length === 0) return []
    const parsed = JSON.parse(out)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

function processTable() {
  return psJson(
    'Get-CimInstance Win32_Process -Filter "Name=\'vibe-acp.exe\' OR Name=\'opencode.exe\' OR Name=\'OpenCode.exe\' OR Name=\'python.exe\'" ' +
      "| Select-Object ProcessId,ParentProcessId,Name,CreationDate | ConvertTo-Json -Compress",
  ).map((row) => ({
    pid: Number(row.ProcessId),
    ppid: Number(row.ParentProcessId),
    name: String(row.Name),
    created: String(row.CreationDate ?? ""),
  }))
}

function descendantsOf(table, rootPid) {
  const byParent = new Map()
  for (const row of table) {
    const list = byParent.get(row.ppid) ?? []
    list.push(row)
    byParent.set(row.ppid, list)
  }
  const found = []
  const queue = [rootPid]
  const seen = new Set()
  while (queue.length > 0) {
    const pid = queue.shift()
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      found.push(child)
      queue.push(child.pid)
    }
  }
  return found
}

function cpuOf(pid) {
  const rows = psJson(`Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue | Select-Object Id,CPU | ConvertTo-Json -Compress`)
  const row = rows[0]
  if (!row || row.CPU === undefined || row.CPU === null) return undefined
  return Number(row.CPU)
}

function taskkill(pid) {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
  } catch {
    /* already gone */
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const sessionModel = assertModelBudget("session", args.model)
  const childModel = assertModelBudget("child", args.childModel)
  const utilityModel = parseModel(args.utilityModel)
  if (!ALLOWED_MODELS.child.ids.get(utilityModel.key) && !ALLOWED_MODELS.session.ids.get(utilityModel.key)) {
    throw new ModelBudgetRefused(`MODEL BUDGET REFUSED: utility model "${args.utilityModel}" is not allowed`)
  }
  if (args.prestart !== "on" && args.prestart !== "off") throw new Error("--prestart is on or off")
  const hostTools =
    args.hostTools === undefined || args.hostTools === "auto"
      ? undefined
      : args.hostTools === "off"
        ? []
        : args.hostTools.split(",").map((name) => name.trim()).filter((name) => name.length > 0)
  const deadlineMs = args.deadlineMs ?? 1800000

  const pluginRoot = WIN(path.resolve(args.pluginRoot))
  const opencodeExe = WIN(path.resolve(args.opencode))
  const vibeAcp = WIN(path.resolve(args.vibeAcp))
  for (const [label, file] of [["opencode", opencodeExe], ["vibe-acp", vibeAcp]]) {
    if (!fs.existsSync(file)) throw new Error(`${label} not found: ${file}`)
  }
  const scenarioFile = path.resolve(args.scenario)
  const operatorHome = WIN(process.env.USERPROFILE ?? process.env.HOME ?? os.homedir())
  const vibeHome = WIN(path.join(operatorHome, ".vibe"))

  const outRoot = path.resolve(args.out)
  const runDir = path.join(outRoot, `live-${args.phase}-${ts()}`)
  for (const dir of ["home", "xdg/config", "xdg/data", "xdg/cache", "xdg/state", "work", "tmp", "tap"]) {
    fs.mkdirSync(path.join(runDir, dir), { recursive: true })
  }
  const pluginStderr = path.join(runDir, "plugin-stderr.log")
  fs.writeFileSync(pluginStderr, "")
  const liveLog = path.join(runDir, "live.log")
  fs.writeFileSync(liveLog, "")
  const whisper = (line) => {
    const stamped = `${now()} ${line}`
    console.log(stamped)
    fs.appendFileSync(liveLog, stamped + "\n")
  }

  const pluginDir = args.reusePlugin ? WIN(path.resolve(args.reusePlugin)) : path.join(runDir, "plugin")
  if (args.reusePlugin) {
    if (!fs.existsSync(path.join(pluginDir, "src", "plugin.ts"))) throw new Error(`--reuse-plugin has no src/plugin.ts: ${pluginDir}`)
    whisper(`reusing plugin copy ${pluginDir}`)
  } else {
    fs.cpSync(path.join(pluginRoot, "src"), path.join(pluginDir, "src"), { recursive: true })
    fs.copyFileSync(path.join(pluginRoot, "package.json"), path.join(pluginDir, "package.json"))
    fs.cpSync(path.join(pluginRoot, "skills"), path.join(pluginDir, "skills"), { recursive: true })
    fs.cpSync(path.join(pluginRoot, "node_modules"), path.join(pluginDir, "node_modules"), { recursive: true })
  }
  const tapDir = path.join(runDir, "tap")
  writeTap(tapDir, pluginDir)

  const work = args.work ? WIN(path.resolve(args.work)) : path.join(runDir, "work")
  fs.mkdirSync(work, { recursive: true })
  const xdg = path.join(runDir, "xdg")
  const configFile = path.join(xdg, "config", "opencode", "opencode.json")
  const permissions =
    args.permissionRules === "open"
      ? []
      : [
          { action: "subagent", resource: "*", effect: "allow" },
          { action: "skill", resource: "*", effect: "allow" },
          { action: "todowrite", resource: "*", effect: "allow" },
          // The relay is under test: a Vibe shell command must reach OpenCode's own
          // approval surface, so every shell ask is published instead of denied.
          { action: "shell", resource: "*", effect: "ask" },
        ]
  const pluginOptions = {
    binary: vibeAcp,
    bridgeBinary: WIN(process.execPath),
    prestart: args.prestart === "on",
  }
  if (hostTools !== undefined) pluginOptions.hostTools = hostTools
  const buildAgent = { model: modelRef(sessionModel) }
  // OMO's shape: the agent's own provider options, merged over the model settings.
  if (args.agentMode !== undefined) buildAgent.options = { mode: args.agentMode }
  const config = {
    model: modelRef(sessionModel),
    plugins: [{ package: WIN(tapDir), options: pluginOptions }],
    agents: {
      general: { model: modelRef(childModel) },
      title: { model: modelRef(utilityModel) },
      compaction: { model: modelRef(utilityModel) },
      summary: { model: modelRef(utilityModel) },
      build: buildAgent,
      plan: { model: modelRef(utilityModel) },
      explore: { model: modelRef(utilityModel) },
    },
  }
  if (permissions.length > 0) config.permissions = permissions
  // The host settings a scenario needs to reach a threshold in a short run (compaction's
  // `buffer`/`keep`), merged over the rig's own model and plugin wiring. The file is the
  // scenario's, so it can only add what the rig did not set.
  if (args.configExtra !== undefined) {
    const extra = JSON.parse(fs.readFileSync(args.configExtra, "utf8"))
    for (const [key, value] of Object.entries(extra)) {
      if (config[key] !== undefined) throw new Error(`--config-extra would replace the rig's own "${key}"`)
      config[key] = value
    }
    whisper(`config extra: ${Object.keys(extra).join(", ")}`)
  }
  writeJson(configFile, config)

  const operatorAuth = path.join(operatorHome, ".local", "share", "opencode", "auth.json")
  const runAuth = path.join(xdg, "data", "opencode", "auth.json")
  if (fs.existsSync(operatorAuth)) {
    fs.mkdirSync(path.dirname(runAuth), { recursive: true })
    fs.copyFileSync(operatorAuth, runAuth)
    whisper("credentials: the operator's auth.json was copied into the run's isolated data home")
  } else {
    whisper(`credentials: no auth.json at ${operatorAuth}; providers that need one will fail`)
  }

  const password = `live-${ts()}-${Math.floor(Math.random() * 1e6)}`
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue
    env[key] = value
  }
  Object.assign(env, {
    HOME: WIN(path.join(runDir, "home")),
    USERPROFILE: WIN(path.join(runDir, "home")),
    XDG_CONFIG_HOME: WIN(path.join(xdg, "config")),
    XDG_DATA_HOME: WIN(path.join(xdg, "data")),
    XDG_CACHE_HOME: WIN(path.join(xdg, "cache")),
    XDG_STATE_HOME: WIN(path.join(xdg, "state")),
    TMP: WIN(path.join(runDir, "tmp")),
    TEMP: WIN(path.join(runDir, "tmp")),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PASSWORD: password,
    VIBE_HOME: vibeHome,
    VIBE_AGENT_DEBUG: "1",
    VIBE_AGENT_STDERR_LOG: WIN(pluginStderr),
  })

  const port = await pickPort(args.port ?? 4790)
  whisper(`run ${runDir}`)
  whisper(`plugin ${pluginDir}`)
  whisper(`session cwd ${work}`)
  whisper(
    `parent ${args.model} / child ${args.childModel} / utility ${args.utilityModel} / port ${port} / ` +
      `prestart ${args.prestart} / hostTools ${hostTools === undefined ? "auto" : JSON.stringify(hostTools)}`,
  )

  const serveLog = path.join(runDir, "opencode-serve.log")
  fs.writeFileSync(serveLog, "")
  const server = { proc: undefined, pid: undefined }
  const spawnServer = () => {
    const proc = spawn(opencodeExe, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: work,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    proc.stdout.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
    proc.stderr.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
    server.proc = proc
    server.pid = proc.pid
    return proc
  }
  const killServer = async () => {
    if (server.pid === undefined) return
    const pid = server.pid
    taskkill(pid)
    for (let i = 0; i < 60; i += 1) {
      if (!processTable().some((row) => row.pid === pid)) break
      await sleep(250)
    }
    for (let i = 0; i < 40; i += 1) {
      if (await portFree(port)) break
      await sleep(250)
    }
    server.pid = undefined
  }
  process.on("exit", () => {
    if (server.pid !== undefined) taskkill(server.pid)
  })

  const api = makeApi(port, password)
  const deadline = Date.now() + deadlineMs
  const opencodeLog = path.join(xdg, "data", "opencode", "log", "opencode.log")
  const runDb = path.join(xdg, "data", "opencode", "opencode.db")
  const tapText = () => (fs.existsSync(pluginStderr) ? fs.readFileSync(pluginStderr, "utf8") : "")

  // ---- note + transcript taps ------------------------------------------------------------
  const notes = []
  const transcript = path.join(runDir, "transcript.jsonl")
  fs.writeFileSync(transcript, "")
  let tapRead = 0
  let serveRead = 0
  const seenMessages = new Set()
  const observedSessions = new Map()
  const observedModels = new Set()
  let stopped = false

  const absorb = (text, each) => {
    for (const raw of text.split("\n")) {
      const line = raw.trim()
      if (line.length > 0) each(line)
    }
  }

  const noteTimer = setInterval(() => {
    if (stopped) return
    const fresh = tapText()
    if (fresh.length > tapRead) {
      absorb(fresh.slice(tapRead), (line) => {
        if (!line.includes("[vibe-agent]")) return
        const entry = { at: now(), note: line.slice(line.indexOf("[vibe-agent]") + "[vibe-agent]".length).trim() }
        notes.push(entry)
        fs.appendFileSync(path.join(runDir, "notes.jsonl"), JSON.stringify(entry) + "\n")
        whisper(`plugin ${line}`)
      })
      tapRead = fresh.length
    }
    // The server's own stderr repeats the tap's lines on 2.4.4; only its lines that the
    // tap did not carry are kept, so one note is counted once.
    if (fs.existsSync(serveLog)) {
      const serveText = fs.readFileSync(serveLog, "utf8")
      if (serveText.length > serveRead) {
        absorb(serveText.slice(serveRead), (line) => {
          if (!line.includes("[vibe-agent]")) return
          const text = line.slice(line.indexOf("[vibe-agent]") + "[vibe-agent]".length).trim()
          const duplicate = notes.some((known) => known.note === text && Date.now() - Date.parse(known.at) < 2000)
          if (duplicate) return
          const entry = { at: now(), note: text, source: "server" }
          notes.push(entry)
          fs.appendFileSync(path.join(runDir, "notes.jsonl"), JSON.stringify(entry) + "\n")
          whisper(`server ${line}`)
        })
        serveRead = serveText.length
      }
    }
  }, 250)

  // The API's page cursor: a bare string, or an object wrapping one. Decoded here because
  // everything below this line is the host's JSON, not a type this rig controls.
  const asText = (value) => (Object.prototype.toString.call(value) === "[object String]" ? value : undefined)
  const fetchAllMessages = async (sessionID) => {
    const all = []
    let cursor
    for (let page = 0; page < 20; page += 1) {
      const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`
      const res = await api("GET", `/session/${sessionID}/message${query}`, undefined, 20000)
      const data = res.json?.data
      if (!Array.isArray(data)) return all
      all.push(...data)
      const next = res.json?.cursor?.next
      if (next === null || next === undefined) break
      cursor = asText(next) ?? asText(next?.cursor) ?? asText(next?.value)
      if (cursor === undefined) break
    }
    return all
  }

  const scanSessions = async () => {
    const sessions = (await api("GET", "/session", undefined, 10000)).json?.data ?? []
    for (const session of sessions) {
      if (session?.id === undefined) continue
      observedSessions.set(session.id, session)
      const model = session.model
      if (model?.providerID && model?.id) {
        observedModels.add(`${model.providerID}/${model.id}${model.variant ? "#" + model.variant : ""}`)
      }
      const messages = await fetchAllMessages(session.id)
      for (const message of messages) {
        const key = `${session.id}:${message?.id}`
        if (seenMessages.has(key)) continue
        seenMessages.add(key)
        if (message?.model?.providerID && message?.model?.id) {
          observedModels.add(
            `${message.model.providerID}/${message.model.id}${message.model.variant ? "#" + message.model.variant : ""}`,
          )
        }
        fs.appendFileSync(
          transcript,
          JSON.stringify({ at: now(), sessionID: session.id, parentID: session.parentID ?? null, message }) + "\n",
        )
      }
    }
    return sessions
  }
  const scanTimer = setInterval(() => {
    scanSessions().catch(() => undefined)
  }, 1500)

  // ---- helpers ---------------------------------------------------------------------------
  const get = async (route, timeoutMs) => (await api("GET", route, undefined, timeoutMs)).json?.data
  const messagesOf = async (sessionID) => fetchAllMessages(sessionID)
  const sessionOf = async (sessionID) => get(`/session/${sessionID}`, 20000)
  const createSession = async (title) => {
    const created = await api("POST", "/session", title ? { title } : {})
    const id = created.json?.data?.id ?? created.json?.id
    if (!id) throw new Error(`session create failed: ${created.status} ${JSON.stringify(created.json).slice(0, 300)}`)
    return id
  }
  const setModel = async (sessionID, model = sessionModel) => {
    const selection = { providerID: model.providerID, id: model.id }
    if (model.variant) selection.variant = model.variant
    const result = await api("POST", `/session/${sessionID}/model`, { model: selection })
    return result
  }
  const post = async (sessionID, text, options = {}) => {
    const body = { text }
    if (options.delivery) body.delivery = options.delivery
    if (options.files) body.files = options.files
    const sent = await api("POST", `/session/${sessionID}/prompt`, body, options.timeoutMs ?? 60000)
    return { status: sent.status, json: sent.json, id: sent.json?.data?.id }
  }
  const command = async (sessionID, name, text = "", options = {}) => {
    const body = { name, text }
    if (options.delivery) body.delivery = options.delivery
    if (options.files) body.files = options.files
    const sent = await api("POST", `/session/${sessionID}/command`, body, options.timeoutMs ?? 60000)
    return { status: sent.status, json: sent.json }
  }
  const pendingPermissions = async (sessionID) =>
    (await api("GET", `/session/${sessionID}/permission`, undefined, 20000)).json?.data ?? []
  const replyPermission = async (sessionID, requestID, decision, message) => {
    const body = { decision }
    if (message !== undefined) body.message = message
    return api("POST", `/session/${sessionID}/permission/${requestID}/reply`, body)
  }
  const noteIndex = () => notes.length
  const notesSince = (index) => notes.slice(index)
  const endCount = (sessionID) => notes.filter((entry) => entry.note.startsWith("turn.ended ") && entry.note.includes(`"sessionID":"${sessionID}"`)).length
  const waitFor = async (fn, { timeoutMs = 120000, intervalMs = 500, label = "condition" } = {}) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs && Date.now() < deadline) {
      const value = await fn()
      if (value) return value
      await sleep(intervalMs)
    }
    throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
  }
  const waitTurnEnds = async (sessionID, count = 1, timeoutMs = 240000) => {
    const before = endCount(sessionID)
    return waitFor(() => endCount(sessionID) >= before + count, { timeoutMs, label: `${count} more turn.ended on ${sessionID}` })
  }
  const waitNote = async (predicate, timeoutMs = 120000, since = 0) =>
    waitFor(() => notesSince(since).find((entry) => predicate(entry.note)), { timeoutMs, label: "plugin note" })
  const assistantTexts = (messages) =>
    messages
      .filter((message) => message?.type === "assistant")
      .map((message) => ({
        id: message.id,
        finish: message.finish,
        error: message.error,
        tokens: message.tokens,
        text: (message.content ?? [])
          .filter((part) => part?.type === "text")
          .map((part) => part.text)
          .join("\n"),
        tools: (message.content ?? []).filter((part) => part?.type === "tool"),
        time: message.time,
      }))
  const assistantContaining = (messages, needle) => assistantTexts(messages).filter((entry) => entry.text.includes(needle))
  const db = (sql, params = []) => {
    if (!fs.existsSync(runDb)) return []
    let database
    try {
      database = new DatabaseSync(runDb, { readOnly: true })
    } catch {
      return []
    }
    try {
      return database.prepare(sql).all(...params)
    } finally {
      try {
        database.close()
      } catch {
        /* the host holds it */
      }
    }
  }
  const dbParts = (sessionID) => {
    try {
      return db("select message_id, call_id, type, data from session_part where session_id = ?", [sessionID]).map((row) => {
        let data
        try {
          data = JSON.parse(row.data)
        } catch {
          data = row.data
        }
        return { id: row.call_id ?? `${row.message_id}:${row.type}`, messageID: row.message_id, type: row.type, data }
      })
    } catch {
      return []
    }
  }
  const processes = async () => {
    const table = processTable()
    const mine = server.pid === undefined ? [] : descendantsOf(table, server.pid)
    return { table, mine, vibe: mine.filter((row) => row.name.toLowerCase() === "vibe-acp.exe") }
  }
  const cpuPercent = async (pid, ms = 2000) => {
    const first = cpuOf(pid)
    if (first === undefined) return undefined
    await sleep(ms)
    const second = cpuOf(pid)
    if (second === undefined) return undefined
    const cores = os.cpus().length || 1
    return Math.max(0, ((second - first) / (ms / 1000) / cores) * 100)
  }

  let autoAnswer = { sessionID: undefined, decision: "once", timer: undefined, answered: [] }
  const startAutoAnswer = (sessionID, decision = "once") => {
    stopAutoAnswer()
    autoAnswer = { sessionID, decision, timer: setInterval(async () => {
      try {
        const pending = await pendingPermissions(sessionID)
        for (const request of pending) {
          const reply = await replyPermission(sessionID, request.id, decision)
          autoAnswer.answered.push({ at: now(), id: request.id, action: request.action, resources: request.resources, decision, status: reply.status })
          whisper(`permission auto-answer ${decision} ${request.action} ${JSON.stringify(request.resources)} -> ${reply.status}`)
        }
      } catch {
        /* the next tick retries */
      }
    }, 600) }
  }
  const stopAutoAnswer = () => {
    if (autoAnswer.timer !== undefined) clearInterval(autoAnswer.timer)
    autoAnswer.timer = undefined
  }
  const observations = { run: WIN(runDir), phase: args.phase, startedAt: now(), checks: [], notes: [] }
  const record = (id, status, evidence, detail) => {
    const check = { id, status, evidence }
    if (detail !== undefined) check.detail = detail
    observations.checks.push(check)
    whisper(`CHECK ${id} ${status}: ${evidence}`)
  }
  const attach = (key, value) => {
    observations[key] = value
  }

  const restart = async () => {
    whisper("restarting the OpenCode server with the same home and location")
    await killServer()
    spawnServer()
    await waitFor(async () => (await api("GET", "/session", undefined, 5000)).status === 200, {
      timeoutMs: 180000,
      intervalMs: 500,
      label: "restarted server health",
    })
    whisper("restarted server healthy")
  }

  const ctx = {
    args,
    phase: args.phase,
    api,
    get,
    runDir,
    work,
    port,
    password,
    pluginDir,
    sessionModel,
    childModel,
    utilityModel,
    sleep,
    whisper,
    now,
    observation: observations,
    record,
    attach,
    createSession,
    setModel,
    post,
    command,
    messagesOf,
    sessionOf,
    pendingPermissions,
    replyPermission,
    noteIndex,
    notesSince,
    waitFor,
    waitTurnEnds,
    waitNote,
    assistantTexts,
    assistantContaining,
    db,
    dbParts,
    processes,
    cpuPercent,
    startAutoAnswer,
    stopAutoAnswer,
    autoAnswer: () => autoAnswer,
    restart,
    tapText,
    notes: () => [...notes],
    endCount,
    pluginStderr,
    runDb,
    opencodeLog,
    serveLog,
    scenarioFile,
    deadline,
    isDone: () => Date.now() >= deadline,
    serverPid: () => server.pid,
  }

  let failure
  try {
    spawnServer()
    await waitFor(async () => (await api("GET", "/session", undefined, 5000)).status === 200, {
      timeoutMs: 180000,
      intervalMs: 500,
      label: "server health",
    })
    whisper("server healthy")
    const scenario = await import(new URL(`file:///${WIN(scenarioFile)}`).href)
    if (!(scenario.default instanceof Function)) throw new Error("the scenario module has no default export")
    await scenario.default(ctx)
  } catch (error) {
    failure = error
    whisper(`SCENARIO FAILED: ${String(error?.stack ?? error)}`)
  } finally {
    stopped = true
    clearInterval(noteTimer)
    clearInterval(scanTimer)
    stopAutoAnswer()
    const table = processTable()
    const mineBefore = server.pid === undefined ? [] : descendantsOf(table, server.pid)
    const vibeBefore = mineBefore.filter((row) => row.name.toLowerCase() === "vibe-acp.exe").map((row) => row.pid)
    await killServer()
    await sleep(3000)
    const after = processTable()
    const leftover = vibeBefore.filter((pid) => after.some((row) => row.pid === pid))
    const finalNotes = tapText()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("[vibe-agent]"))
    fs.writeFileSync(pluginStderr, finalNotes.join("\n") + (finalNotes.length > 0 ? "\n" : ""))
    if (fs.existsSync(opencodeLog)) fs.copyFileSync(opencodeLog, path.join(runDir, "opencode.log"))
    Object.assign(observations, {
      finishedAt: now(),
      serverExit: {
        vibeProcessesBeforeKill: vibeBefore,
        leftoverAfterKill: leftover,
        note: leftover.length === 0 ? "no vibe-acp of this server survived the kill" : "vibe-acp survived the kill",
      },
      modelsObserved: [...observedModels],
      sessions: [...observedSessions.values()].map((session) => ({
        id: session.id,
        parentID: session.parentID ?? null,
        title: session.title,
        model: session.model,
        tokens: session.tokens,
      })),
      pluginNoteCount: finalNotes.length,
      scenarioError: failure === undefined ? null : String(failure?.message ?? failure),
    })
    writeJson(path.join(runDir, "observations.json"), observations)
    const outside = [...observedModels].filter((id) => {
      try {
        const model = parseModel(id)
        return !ALLOWED_MODELS.session.ids.has(model.key) && !ALLOWED_MODELS.child.ids.has(model.key)
      } catch {
        return true
      }
    })
    const report = {
      run: WIN(runDir),
      checks: observations.checks,
      modelsObserved: [...observedModels],
      modelBudgetViolations: outside,
      scenarioError: observations.scenarioError,
      serverExit: observations.serverExit,
    }
    writeJson(path.join(runDir, "report.json"), report)
    console.log(JSON.stringify(report, null, 2))
    if (outside.length > 0) {
      console.error(`MODEL BUDGET VIOLATION: ${outside.join(", ")}`)
      process.exitCode = 3
    }
    if (failure !== undefined) process.exitCode = 1
    if (leftover.length > 0) process.exitCode = 4
  }
}

main().catch((error) => {
  if (error instanceof ModelBudgetRefused) {
    console.error(error.message)
    console.error("Nothing was started: no OpenCode server, no Vibe session, no run directory.")
    process.exitCode = 2
    return
  }
  console.error(`live-drive failed: ${String(error?.stack ?? error)}`)
  process.exitCode = 1
})
