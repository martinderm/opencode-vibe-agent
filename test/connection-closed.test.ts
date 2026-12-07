// A connection that closed under a live child (ARCHITECTURE §3.1, §3.5).
//
// One `vibe-acp` per OpenCode session is kept alive across turns, and every turn reuses
// `entry.child` until something retires it. A runtime that closes (or is denied) its
// stdout leaves exactly one state the fixture cannot produce: the process alive, the
// entry's child set, and the ACP connection shut down — the SDK rejects every request on
// it and never reopens it. Before this, that connection was reused forever and the user
// read "could not be reopened", which was not true: nothing had tried.
//
// The close is injected the way the review probe did it, because closing fd 1 portably
// is not something the fake agent can do. Everything after that is the real path: the
// real `Sessions`, a real contained child, and the real `session/load`.

import { describe, expect, test } from "bun:test"
import { conversation, driveTurn, harness, settleTurn, text, userPrompt, waitFor } from "./lib/harness.ts"

/** The connection one session's child publishes, which the SDK closes with a reason. */
interface ChildConnection {
  /** The child this client holds: one tree, replaced only by a handshake that fell back. */
  readonly tree: { readonly connection: { close(reason?: Error): void } }
}

/** The child one session's entry holds, as the registry keeps it. */
function childOf(harnessed: ReturnType<typeof harness>): ChildConnection | undefined {
  const sessions: unknown = harnessed.sessions
  // SAFETY: `Sessions` keeps one entry per session id and the child in it is the `AcpClient`
  // this session started; this test reads only the connection it publishes.
  const entries = (sessions as { entries: Map<string, { child?: ChildConnection } | undefined> }).entries
  return entries.get("session-1")?.child
}

describe("a closed ACP connection", () => {
  test("the child it belonged to is retired, so the next turn respawns and loads the session", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    try {
      await driveTurn(h.sessions, { prompt: userPrompt("one") })
      expect(h.entries("start")).toHaveLength(1)
      expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)

      childOf(h)?.tree.connection.close(new Error("stream closed under it"))
      // The retirement is the observable: the owner hears about the dead connection and
      // takes the child out of the entry, which is what makes the next turn spawn one.
      await waitFor(() => (h.events.some((event) => event.event === "child.exited") ? true : undefined))

      const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
      expect(second.error).toBeUndefined()
      expect(text(second.parts)).toBe("b")
      // A new child on the same Vibe session: the session id survives the retirement, so
      // the conversation continues where it was instead of starting over.
      expect(h.entries("start")).toHaveLength(2)
      expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("a child that exited on its own is retired once, not twice", async () => {
    // The exit and the connection's close are two signals for one end: the handler is
    // guarded by client identity, so the second one must not start a second teardown.
    const h = harness({ turns: [[{ text: "a" }, { exit: 1 }]] })
    try {
      await settleTurn(h.sessions, { prompt: userPrompt("one") })
      await waitFor(() => (h.events.some((event) => event.event === "child.exited") ? true : undefined))
      // Give the connection's own close signal time to arrive after the exit.
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      expect(h.events.filter((event) => event.event === "child.exited")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 30_000)
})
