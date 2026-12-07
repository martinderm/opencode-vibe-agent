// The run root (`CONTRIBUTING` "Verification"): `bunfig.toml` preloads
// `./lib/temp-root.ts`, so every test in a run writes under one directory that is removed
// when the run ends — and a root a killed run left behind is swept at the next start.
//
// `process.on("exit")` cannot do that removal: under `bun test` Bun runs no exit
// listener, and a preload's top-level `afterAll` fires on registration. The removal is
// therefore a detached janitor that watches this process's pid; this file checks the
// observable result, not the mechanism.
//
// The sweep test runs a *top-level* `bun test` in a temp directory of its own, so the
// startup sweep it exercises is that run's own (`./lib/run-roots.ts`), not a nested run's.

import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { rmWithRetry } from "../src/temp.ts"
import {
  bridgeSocketPath,
  LONGEST_TEMP,
  RUN_ROOT_PARENT,
  RUN_ROOT_TTL_MS,
  runRootName,
  SOCKET_ID_LENGTH,
  SOCKET_LIMIT,
} from "./lib/run-roots.ts"
import { waitFor } from "./lib/harness.ts"
import { logDirectory } from "../src/log.ts"

/** A pid no process holds: a real process that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" })
  const pid = child.pid
  await new Promise<void>((resolve) => child.on("exit", () => resolve()))
  if (pid === undefined) throw new Error("the probe process never reported a pid")
  return pid
}

describe("this run's temp directory", () => {
  test("it is a run root, and a child process inherits it", () => {
    const root = tmpdir()
    expect(root).toContain(RUN_ROOT_PARENT)
    // The root's own name: this process's pid, so the next run can tell who owns it.
    expect(basename(root)).toStartWith(`${process.pid}-`)
    // Every temp variable points at the same place, because a spawned child may read any
    // of them: the fake agent, the bridge and the node fixtures all inherit this.
    expect(process.env.TMPDIR).toBe(root)
    expect(process.env.TEMP).toBe(root)
    expect(process.env.TMP).toBe(root)
    // The plugin's own log file is the one thing that does not live in the temp directory:
    // its directory is OpenCode's, resolved from `XDG_DATA_HOME` (ARCHITECTURE §3.11), and a
    // run that left that alone would append to the log of whoever started the suite.
    expect(process.env.XDG_DATA_HOME).toBe(root)
    expect(logDirectory()).toBe(join(root, "opencode", "log"))

    // A spawned child reads the environment it is given, and every child this suite
    // starts is given this process's own. (Bun passes its startup snapshot when `env` is
    // omitted, which is why the handover is explicit.)
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').tmpdir())"], {
      encoding: "utf8",
      env: { ...process.env },
    })
    expect(child.status).toBe(0)
    expect(child.stdout.trim()).toBe(root)
  })
})

describe("the bridge socket path", () => {
  test("it stays inside sun_path for any pid, which the long names did not", () => {
    const id = "0".repeat(SOCKET_ID_LENGTH)
    // The longest pid a unix-socket platform hands out — Linux caps `pid_max` at 4194304 —
    // under the longest temp directory this suite runs under.
    const socket = bridgeSocketPath(join(LONGEST_TEMP, RUN_ROOT_PARENT, runRootName(4_194_304)), id)
    expect(socket.length).toBeLessThanOrEqual(SOCKET_LIMIT)
    // Headroom, so the next rename cannot quietly eat the remaining room.
    expect(SOCKET_LIMIT - socket.length).toBeGreaterThanOrEqual(10)
    // Even a 32-bit pid, which no unix-socket platform uses, stays inside the limit.
    expect(bridgeSocketPath(join(LONGEST_TEMP, RUN_ROOT_PARENT, runRootName(4_294_967_295)), id).length).toBeLessThanOrEqual(
      SOCKET_LIMIT,
    )

    // The shape this replaced, pinned so a longer name cannot come back unnoticed: the
    // same socket under the pre-review run root was over the limit at a 5-digit pid.
    const before = join(
      LONGEST_TEMP,
      "opencode-vibe-agent-tests",
      "12345-AbCdEf",
      `vibe-agent-bridge-test-${"0".repeat(36)}.sock`,
    )
    expect(before.length).toBeGreaterThan(SOCKET_LIMIT)
  })
})

describe("a run that ends", () => {
  test("removes its own root and sweeps what a killed run left behind", async () => {
    // A temp directory of this test's own, so the run started below is a *top-level* run:
    // the sweep that removes these fixtures is that run's own startup sweep.
    const temp = mkdtempSync(join(tmpdir(), "vibe-probe-run-"))
    const parent = join(temp, RUN_ROOT_PARENT)
    mkdirSync(parent, { recursive: true })
    const past = new Date(Date.now() - RUN_ROOT_TTL_MS - 60_000)
    // A root from a run whose process is gone: swept by pid liveness.
    const killed = join(parent, runRootName(await deadPid(), "dead"))
    mkdirSync(killed)
    // A root whose name carries no pid: only age can decide, so an old one goes…
    const unreadable = join(parent, "no-pid-here")
    mkdirSync(unreadable)
    utimesSync(unreadable, past, past)
    // …a fresh one stays, because it may be a run that is starting right now…
    const starting = join(parent, "also-no-pid")
    mkdirSync(starting)
    // …and a root whose pid is alive is never a candidate.
    const live = join(parent, runRootName(process.pid, "live"))
    mkdirSync(live)

    const preload = join(import.meta.dir, "lib", "temp-root.ts").replaceAll("\\", "/")
    writeFileSync(join(temp, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`, "utf8")
    writeFileSync(
      join(temp, "probe.test.ts"),
      [
        'import { expect, test } from "bun:test"',
        'import { mkdtempSync } from "node:fs"',
        'import { tmpdir } from "node:os"',
        'import { basename, join } from "node:path"',
        'test("the preload replaced the inherited temp directory", () => {',
        "  // The inherited value is this test's temp directory, named after its parent pid:",
        "  // only the preload could have replaced it with one named after this process.",
        "  expect(basename(tmpdir())).toStartWith(`${process.pid}-`)",
        '  mkdtempSync(join(tmpdir(), "vibe-inner-"))',
        "})",
        "",
      ].join("\n"),
      "utf8",
    )

    try {
      const child = spawnSync(process.execPath, ["test"], {
        cwd: temp,
        encoding: "utf8",
        // The child is given this process's environment with its own temp directory, so
        // its run root lives under the parent above — which is what it sweeps.
        env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
      })
      // Bun reports a test run on stderr, so both streams are the run's own output.
      expect(`${child.stdout}${child.stderr}`).toContain("1 pass")
      expect(child.status).toBe(0)

      expect(existsSync(killed)).toBe(false)
      expect(existsSync(unreadable)).toBe(false)
      expect(existsSync(starting)).toBe(true)
      expect(existsSync(live)).toBe(true)

      // The child's root is removed by its own janitor once the child is gone, so the
      // parent settles on the two entries the rules keep.
      const settled = await waitFor(() => {
        const entries = readdirSync(parent)
        return entries.some((name) => /^(\d+)-/.test(name) && name !== basename(live)) ? undefined : entries.sort()
      })
      expect(settled).toEqual([basename(live), basename(starting)].sort())
    } finally {
      // The child's janitor may still be exiting when the assertions finish; a retry is
      // what the suite's own removal needs here too.
      await rmWithRetry(temp)
    }
  })
})
