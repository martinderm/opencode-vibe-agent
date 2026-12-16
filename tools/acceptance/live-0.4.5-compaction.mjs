// Scenario for the 0.4.5 live check of #56: a checkpoint OpenCode applied from its
// background precompute must continue the Vibe session instead of restarting it, and one
// checkpoint must cost at most one `/compact`.
//
//   aggressive  the #56 config (compaction.buffer 95%, keep.tokens 200) and ten turns; the
//               checkpoints this reaches are the ones the issue reproduced
//   default     the rig's own config with `compaction` omitted; reports whether the default
//               threshold is reachable in a short run at all
//   checkpoint  the same shape driven by the host's own `/compact`, because this model's
//               published window (1 048 576) puts the automatic threshold out of reach
//   probe       one turn, for checking the boot ordering without paying for ten
//
// The counts come from the plugin's own notes, which is the surface the issue quotes:
// `compaction.observed` is a checkpoint applied and witnessed, `compaction.planned` is how
// the next turn placed it, `session.compacted` is one `/compact` (with `covered` when the
// hook served the checkpoint, without it when the mirror sent its own), and
// `session.restarted {"reason":"lineage"}` is the cold start the fix removes.
//
// Nothing here asserts a pass it did not observe: a threshold that was never crossed is
// recorded as not-reached, not as a pass.

import fs from "node:fs"

const noteJson = (note) => {
  const brace = note.indexOf("{")
  if (brace < 0) return undefined
  try {
    return JSON.parse(note.slice(brace))
  } catch {
    return undefined
  }
}

const notesMatching = (notes, prefix) => notes.filter((entry) => entry.note.startsWith(prefix))

const parsed = (notes, prefix) =>
  notesMatching(notes, prefix)
    .map((entry) => noteJson(entry.note))
    .filter((value) => value !== undefined)

/**
 * How many times the host has reloaded its provider list. This is the only route the host
 * re-resolves a model through, and `/api/provider` is not a success signal (§rig README), so
 * the log is what a scenario can wait on.
 */
const providerUpdates = (file) => {
  try {
    return (fs.readFileSync(file, "utf8").match(/event\.type=provider\.updated/g) ?? []).length
  } catch {
    return 0
  }
}

/**
 * The model must be selected after the plugin's discovery has published it; before that a
 * request is a route the host cannot resolve (`provider.no-route`). The plugin imports on
 * the first request that needs it, so this waits for its activation only as long as it
 * takes to appear and then selects the model; `firstTurn` retries what that misses.
 */
async function prepare(ctx, sessionID) {
  try {
    await ctx.waitFor(() => /\[vibe-agent\] runtime\.(resolved|placeholder)/.test(ctx.tapText()), {
      timeoutMs: 25000,
      intervalMs: 1000,
      label: "activation",
    })
    ctx.whisper("activation seen")
  } catch {
    ctx.whisper("activation not seen in 25 s; selecting the model anyway")
  }
  const selected = await ctx.setModel(sessionID)
  ctx.whisper(`model selected: ${selected.status}`)
  if (selected.status >= 400) throw new Error(`model selection refused: ${selected.status}`)
  await ctx.sleep(1000)
  ctx.startAutoAnswer(sessionID, "once")
}

/**
 * The first turn, retried the way `live-0.3.0-scenario.mjs` retries it: a request that
 * arrives before the host has a route fails without reaching the provider, and the route
 * appears only after the catalogue reload that follows the plugin's discovery. So each
 * retry waits for that reload and selects the model again. Only a failure this attempt
 * produced counts, so an earlier refusal is not mistaken for this one's.
 */
async function firstTurn(ctx, sessionID, text) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const before = ctx.endCount(sessionID)
    const known = new Set((await ctx.messagesOf(sessionID)).map((message) => message?.id))
    const sent = await ctx.post(sessionID, text)
    if (sent.status >= 400) throw new Error(`prompt refused: ${sent.status} ${JSON.stringify(sent.json).slice(0, 300)}`)
    const outcome = await ctx.waitFor(
      async () => {
        if (ctx.endCount(sessionID) > before) return "ended"
        const messages = await ctx.messagesOf(sessionID)
        const failed = messages.find((message) => !known.has(message?.id) && message?.error !== undefined)
        return failed === undefined ? undefined : failed.error.type ?? "failed"
      },
      { timeoutMs: 300000, intervalMs: 1000, label: "the first turn" },
    )
    if (outcome === "ended") return
    ctx.whisper(`first turn attempt ${attempt}: ${outcome}; waiting for the catalogue and re-selecting`)
    const seen = providerUpdates(ctx.opencodeLog)
    try {
      await ctx.waitFor(() => providerUpdates(ctx.opencodeLog) > seen, {
        timeoutMs: 60000,
        intervalMs: 1000,
        label: "the catalogue to reload",
      })
      ctx.whisper("the catalogue reloaded")
    } catch {
      ctx.whisper("the catalogue did not reload in 60 s")
    }
    await ctx.setModel(sessionID)
    await ctx.sleep(1000)
  }
  throw new Error("the first turn never ran")
}

/** One prompt, then the turn's end; a prompt the host refused is a recorded failure. */
async function turn(ctx, sessionID, text, timeoutMs = 240000) {
  const sent = await ctx.post(sessionID, text, { timeoutMs: 60000 })
  if (sent.status >= 400) throw new Error(`prompt refused: ${sent.status} ${JSON.stringify(sent.json).slice(0, 300)}`)
  await ctx.waitTurnEnds(sessionID, 1, timeoutMs)
  // The hook runs after the turn's last request, so the notes it writes land just after it.
  await ctx.sleep(1500)
}

const PROMPTS = [
  "In three sentences, name the three primary colours and one object of each.",
  "In three sentences, describe how a bicycle chain transfers power to a wheel.",
  "In three sentences, explain why the sky appears blue during the day.",
  "In three sentences, list three uses of a paper clip beyond clipping paper.",
  "In three sentences, describe the first steps of baking bread.",
  "In three sentences, explain what a checksum is and why files use one.",
  "In three sentences, name three rivers in Europe and one city on each.",
  "In three sentences, describe how a refrigerator keeps food cold.",
  "In three sentences, explain the difference between a stack and a queue.",
  "In three sentences, describe three ways to keep a small garden watered.",
  "In three sentences, explain what a tide is and what causes it.",
  "In three sentences, name three musical instruments and the family of each.",
]

/**
 * The census: every count the check is about, read from the plugin's own notes. A threshold
 * that was never crossed is `not-reached`, never a pass.
 */
async function census(ctx, scope) {
  // One checkpoint can be planned by more than one turn (a prompt plus a follow-up), so let
  // the session settle before the count.
  await ctx.sleep(3000)
  const notes = ctx.notes()
  const observed = parsed(notes, "compaction.observed")
  const planned = parsed(notes, "compaction.planned")
  const unplaced = parsed(notes, "compaction.unplaced")
  const compacted = parsed(notes, "session.compacted")
  const reused = parsed(notes, "compaction.reused")
  const failed = parsed(notes, "session.compact.failed")
  const noSummary = parsed(notes, "session.compact.no-summary")
  const restarted = parsed(notes, "session.restarted")
  const byLineage = restarted.filter((entry) => entry.reason === "lineage")
  const reopened = restarted.filter((entry) => entry.reason !== "lineage")
  const notContinued = planned.filter((entry) => entry.continues === false)
  const covered = compacted.filter((entry) => entry.covered !== undefined)

  ctx.attach("counts", {
    observed: observed.length,
    planned: planned.length,
    continues: planned.filter((entry) => entry.continues === true).length,
    notContinued: notContinued.length,
    unplaced: unplaced.length,
    compacted: compacted.length,
    covered: covered.length,
    reused: reused.length,
    failed: failed.length,
    noSummary: noSummary.length,
    restarted: restarted.length,
    byLineage: byLineage.length,
    reopened: reopened.map((entry) => entry.reason),
  })
  ctx.attach("plans", planned)
  ctx.attach("unplaced", unplaced)

  const evidence = JSON.stringify({
    observed: observed.length,
    planned: planned.length,
    continues: planned.filter((entry) => entry.continues === true).length,
    compacted: compacted.length,
    reused: reused.length,
    lineage: byLineage.length,
  })
  if (observed.length === 0) {
    ctx.record("checkpoint.reached", "not-reached", `no checkpoint on ${scope} with the ${ctx.phase} config`)
    return
  }
  ctx.record("checkpoint.reached", "PASS", `${observed.length} checkpoints on ${scope}`)
  // A later turn that opens with a checkpoint its own session already delivered plans
  // `continues: false` on purpose — it is a catch-up, not a restart — so what this checks is
  // that nothing was left unplaced and that each applied checkpoint continued when it counted.
  const continued = unplaced.length === 0
  ctx.record(
    "checkpoint.continued",
    continued && planned.filter((entry) => entry.continues === true).length >= observed.length ? "PASS" : "FAIL",
    `${evidence}, ${unplaced.length} unplaced, ${notContinued.length} catch-ups`,
    unplaced.length === 0 ? undefined : { unplaced },
  )
  ctx.record(
    "session.continued",
    byLineage.length === 0 ? "PASS" : "FAIL",
    `${byLineage.length} lineage restarts; other restarts ${JSON.stringify(reopened.map((entry) => entry.reason))}`,
  )
  ctx.record(
    "compact.once",
    compacted.length <= observed.length ? "PASS" : "FAIL",
    `${compacted.length} /compact for ${observed.length} checkpoints (${covered.length} served by the hook, ${reused.length} reused)`,
  )
  ctx.record("compact.failed", failed.length + noSummary.length === 0 ? "PASS" : "FAIL", `${failed.length} failed, ${noSummary.length} without summary`)
}

async function drive(ctx, turns) {
  ctx.whisper(`scenario started (${ctx.phase})`)
  const sessionID = await ctx.createSession(`0.4.5 ${ctx.phase}`)
  ctx.attach("sessionID", sessionID)
  ctx.whisper(`session created ${sessionID}`)
  await prepare(ctx, sessionID)
  await firstTurn(ctx, sessionID, PROMPTS[0])
  for (let index = 1; index < turns; index += 1) {
    if (ctx.isDone()) {
      ctx.record("turns", "not-reached", `the deadline ended the run after ${index} of ${turns} turns`)
      break
    }
    ctx.whisper(`turn ${index + 1} of ${turns}`)
    await turn(ctx, sessionID, PROMPTS[index % PROMPTS.length])
  }
  ctx.attach("turns", turns)
  await census(ctx, `${turns} turns`)
}

/**
 * `/compact` and the turn it runs; the host answers the command in a turn of its own.
 */
async function compactTurn(ctx, sessionID) {
  // `/compact` is the host's own route, not one of its slash commands (`POST …/command` 400s
  // on it and the command registry does not list it).
  const before = parsed(ctx.notes(), "compaction.observed").length
  const sent = await ctx.api("POST", `/session/${sessionID}/compact`, {})
  if (sent.status >= 400) throw new Error(`/compact refused: ${sent.status} ${JSON.stringify(sent.json).slice(0, 200)}`)
  await ctx.waitFor(() => (parsed(ctx.notes(), "compaction.observed").length > before ? true : undefined), {
    timeoutMs: 300000,
    intervalMs: 1000,
    label: "the applied checkpoint",
  })
  // The checkpoint the host then opens the next request with lands just after it.
  await ctx.sleep(3000)
}

/**
 * The shape #56 reports, driven by the host's own `/compact` instead of its threshold: this
 * model publishes a 1 048 576-token window, so the automatic path cannot be reached in a
 * run this length. Each applied checkpoint is then followed by turns that open with it.
 */
async function checkpointPhase(ctx) {
  ctx.whisper(`scenario started (${ctx.phase})`)
  const sessionID = await ctx.createSession("0.4.5 checkpoint")
  ctx.attach("sessionID", sessionID)
  ctx.whisper(`session created ${sessionID}`)
  await prepare(ctx, sessionID)
  await firstTurn(ctx, sessionID, PROMPTS[0])
  await turn(ctx, sessionID, PROMPTS[1])
  await turn(ctx, sessionID, PROMPTS[2])
  await compactTurn(ctx, sessionID)
  ctx.whisper("first checkpoint applied")
  await turn(ctx, sessionID, PROMPTS[3])
  await turn(ctx, sessionID, PROMPTS[4])
  await compactTurn(ctx, sessionID)
  ctx.whisper("second checkpoint applied")
  await turn(ctx, sessionID, PROMPTS[5])
  await turn(ctx, sessionID, PROMPTS[6])
  await census(ctx, "two /compact turns and six asks")
}

export default async function (ctx) {
  if (ctx.phase === "aggressive") return await drive(ctx, 10)
  if (ctx.phase === "default") return await drive(ctx, 12)
  if (ctx.phase === "probe") return await drive(ctx, 1)
  if (ctx.phase === "checkpoint") return await checkpointPhase(ctx)
  throw new Error(`unknown phase ${ctx.phase}`)
}
