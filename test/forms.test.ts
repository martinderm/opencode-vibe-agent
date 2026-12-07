// The OpenCode form surface, driven over a real local service (ARCHITECTURE §4.7).
//
// Nothing is mocked: each case starts a `Bun.serve` host that speaks the routes
// `@opencode/client` really uses — `/api/info`, `/api/session/:id/form`,
// `/api/session/:id/form/:id`, its `/reply` and the `/api/event` stream — writes a
// real registration file, and lets `connectOpenCodeForms` discover it the way it
// discovers the host's own service. What the plugin sends and reads is then the
// client's own bytes, not a stand-in for them.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Form } from "@opencode/schema/form"
import { connectOpenCodeForms, formSource, type FormBridge, type FormOutcome } from "../src/acp/forms.ts"

interface FakeForm {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly metadata?: unknown
  readonly fields: readonly unknown[]
  state: "pending" | "answered" | "cancelled"
  answer?: Form.Answer
  message?: string
}

/** One event frame, as the host publishes it on `/api/event`. */
type FormEvent =
  | { readonly type: "form.replied"; readonly data: { readonly id: string; readonly sessionID: string; readonly answer: Form.Answer } }
  | { readonly type: "form.cancelled"; readonly data: { readonly id: string; readonly sessionID: string } }

/** One live service under test, with the counts its routes saw. */
interface FakeService {
  readonly bridge: FormBridge
  /** The registration file this service is discovered through. */
  readonly file: string
  readonly forms: Map<string, FakeForm>
  readonly reads: { count: number }
  readonly deletes: Array<{ readonly id: string; readonly message?: string }>
  readonly creates: unknown[]
  readonly streams: number
  /** Settles a form the way a user answering the dock does, then announces it. */
  answer(id: string, answer: Form.Answer): void
  dismiss(id: string): void
  /** Fails the next `reads` detail reads, as a service under load does. */
  failReads(reads: number, status?: number): void
  close(): void
}

const JSON_TYPE = { "content-type": "application/json" }
/**
 * The body a host answers with for a form it no longer holds. `@opencode/client` reads
 * this declared-status payload and names the error from `_tag`, which is how the bridge
 * knows nobody is left to answer. Kept as wire text: it is the host's JSON, not a tagged
 * value this test constructs.
 */
const GONE_BODY = '{"_tag":"FormNotFoundError","message":"no such form"}'
/** The same for a read the service could not answer, which is a retry, not an answer. */
const BUSY_BODY = '{"_tag":"Unavailable","message":"busy"}'
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/**
 * Starts a service that answers the form routes, and connects the plugin to it through
 * a registration file — the same discovery path a real host uses.
 */
async function service(options: {
  readonly pid?: number
  readonly hostPID?: number | null
  readonly version?: string
  readonly register?: boolean
} = {}): Promise<FakeService> {
  const pid = options.pid ?? process.pid
  const version = options.version ?? "2.4.2"
  const forms = new Map<string, FakeForm>()
  const reads = { count: 0 }
  const deletes: Array<{ id: string; message?: string }> = []
  const creates: unknown[] = []
  const listeners = new Set<(event: FormEvent) => void>()
  let streams = 0
  let failing = 0
  let failingStatus = 500

  const broadcast = (event: FormEvent) => {
    for (const listener of listeners) listener(event)
  }
  const state = (form: FakeForm) => {
    if (form.state === "answered") return { status: "answered", answer: form.answer ?? {} }
    if (form.state === "cancelled") {
      return form.message === undefined ? { status: "cancelled" } : { status: "cancelled", message: form.message }
    }
    return { status: "pending" }
  }
  const detail = (form: FakeForm) => ({
    data: { id: form.id, sessionID: form.sessionID, title: form.title, state: state(form) },
  })

  let origin = ""
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      const url = new URL(request.url)
      const path = url.pathname
      if (path === "/api/info") {
        return Response.json({ version, pid, hostname: "test-host", urls: [origin], paths: { tmp: tmpdir() } })
      }
      if (path === "/api/event") {
        streams += 1
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (event: FormEvent) => {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
            }
            listeners.add(send)
            controller.enqueue(new TextEncoder().encode(": connected\n\n"))
          },
          cancel() {
            for (const listener of listeners) listeners.delete(listener)
          },
        })
        return new Response(body, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        })
      }
      const formRoute = /^\/api\/session\/([^/]+)\/form(?:\/([^/]+))?(\/reply)?$/.exec(path)
      if (formRoute === null) return new Response("not found", { status: 404 })
      const [, sessionID = "", formID, reply] = formRoute
      if (request.method === "POST" && formID === undefined) {
        // SAFETY: the client always POSTs a form body; the fake only reads the fields the
        // route is asked to echo.
        const body = (await request.json()) as { title?: string; metadata?: unknown; fields?: unknown[] }
        creates.push(body)
        const form: FakeForm = {
          id: `form-${forms.size + 1}`,
          sessionID,
          title: String(body.title ?? ""),
          metadata: body.metadata,
          fields: body.fields ?? [],
          state: "pending",
        }
        forms.set(form.id, form)
        return Response.json({ data: { id: form.id, sessionID, title: form.title } }, { headers: JSON_TYPE })
      }
      const form = formID === undefined ? undefined : forms.get(formID)
      if (form === undefined) {
        return new Response(GONE_BODY, { status: 404, headers: JSON_TYPE })
      }
      if (reply !== undefined) {
        // SAFETY: a reply is the dock's own `{ answer }` body; see `answerOf` for the
        // primitive set it carries.
        const body = (await request.json()) as { answer?: Form.Answer }
        form.state = "answered"
        form.answer = body.answer ?? {}
        broadcast({
          type: "form.replied",
          data: { id: form.id, sessionID: form.sessionID, answer: form.answer },
        })
        return new Response(null, { status: 204 })
      }
      if (request.method === "DELETE") {
        deletes.push({ id: form.id, ...(url.searchParams.get("message") === null ? undefined : { message: String(url.searchParams.get("message")) }) })
        if (form.state === "pending") {
          form.state = "cancelled"
          form.message = url.searchParams.get("message") ?? undefined
          broadcast({ type: "form.cancelled", data: { id: form.id, sessionID: form.sessionID } })
        }
        return new Response(null, { status: 204 })
      }
      reads.count += 1
      if (failing > 0) {
        failing -= 1
        return new Response(BUSY_BODY, { status: failingStatus, headers: JSON_TYPE })
      }
      return Response.json(detail(form), { headers: JSON_TYPE })
    },
  })

  origin = server.url.origin
  const dir = mkdtempSync(join(tmpdir(), "vibe-forms-"))
  const file = join(dir, "service.json")
  if (options.register !== false) {
    writeFileSync(
      file,
      JSON.stringify({ version, url: origin, pid, password: "local-service-password" }),
      "utf8",
    )
  }
  const connection = await connectOpenCodeForms({
    file,
    ...(options.hostPID === null || options.hostPID === undefined ? undefined : { hostPID: options.hostPID }),
  })
  cleanups.push(() => {
    void server.stop(true)
    listeners.clear()
  })
  if (connection.forms === undefined) {
    throw new Error(`the fake service was not discovered: ${String(connection.disabled)}`)
  }
  return {
    bridge: connection.forms,
    file,
    forms,
    reads,
    deletes,
    creates,
    get streams() {
      return streams
    },
    answer(id, answer) {
      const form = forms.get(id)
      if (form === undefined) throw new Error(`no form ${id}`)
      form.state = "answered"
      form.answer = answer
      broadcast({ type: "form.replied", data: { id, sessionID: form.sessionID, answer } })
    },
    dismiss(id) {
      const form = forms.get(id)
      if (form === undefined) throw new Error(`no form ${id}`)
      form.state = "cancelled"
      broadcast({ type: "form.cancelled", data: { id, sessionID: form.sessionID } })
    },
    failReads(count, status = 500) {
      failing = count
      failingStatus = status
    },
    close() {
      void server.stop(true)
    },
  }
}

/**
 * Opens a form and starts waiting on it, the way a turn does: the read that closes the
 * subscribe race is the bridge's, and the answer arrives after it.
 */
async function asking(fake: FakeService): Promise<{
  readonly id: string
  readonly outcome: Promise<FormOutcome>
  readonly abort: () => void
}> {
  const { id } = await fake.bridge.create({ sessionID: "session-1", title: "Ask", fields: FIELDS })
  const controller = new AbortController()
  const outcome = fake.bridge.wait({ sessionID: "session-1", formID: id, signal: controller.signal })
  // One read before subscribing: the bridge reads once, then waits on the event stream.
  await pause(50)
  return { id, outcome, abort: () => controller.abort() }
}

/** Settles the question the dock is showing, as a person answering it does. */
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const FIELDS: readonly Form.Field[] = [
  {
    key: "q0",
    title: "Ship it?",
    type: "string",
    required: true,
    custom: true,
    options: [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
    ],
  },
]

describe("connectOpenCodeForms", () => {
  test("a host with no registered service is a logged disable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-forms-"))
    const connection = await connectOpenCodeForms({ file: join(dir, "absent.json") })
    expect(connection.forms).toBeUndefined()
    expect(connection.disabled).toBe("no local OpenCode service is registered")
  })

  test("a service that belongs to another process is refused by pid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-forms-"))
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json({ version: "2.4.2", pid: 999_999, urls: [], paths: { tmp: tmpdir() } }),
    })
    cleanups.push(() => void server.stop(true))
    const file = join(dir, "service.json")
    writeFileSync(file, JSON.stringify({ version: "2.4.2", url: server.url.origin, pid: 999_999 }), "utf8")

    const connection = await connectOpenCodeForms({ file, hostPID: process.pid })
    expect(connection.forms).toBeUndefined()
    expect(connection.disabled).toBe(`the registered service is process 999999, not this host (${process.pid})`)
  })

  test("the host's own service becomes a bridge", async () => {
    const fake = await service({ hostPID: process.pid })
    expect(fake.bridge.usable()).toBe(true)
  })
})

describe("the form bridge", () => {
  test("creates the dock's form with the mapped fields and metadata", async () => {
    const fake = await service({ hostPID: process.pid })
    const created = await fake.bridge.create({
      sessionID: "session-1",
      title: "User input required",
      metadata: { kind: "question" },
      fields: FIELDS,
    })
    expect(created.id).toBe("form-1")
    expect(fake.creates).toEqual([
      {
        title: "User input required",
        metadata: { kind: "question" },
        fields: FIELDS,
      },
    ])
  })

  test("waits on the host's event instead of polling for the answer", async () => {
    const fake = await service({ hostPID: process.pid })
    const asked = await asking(fake)
    fake.answer(asked.id, { q0: "yes" })
    expect(await asked.outcome).toEqual({ status: "answered", answer: { q0: "yes" } })
    // One read, not a 400 ms poll: the answer came on the host's own stream.
    expect(fake.reads.count).toBe(1)
    expect(fake.streams).toBeGreaterThan(0)
  })

  test("a dismissed form is a cancel", async () => {
    const fake = await service({ hostPID: process.pid })
    const asked = await asking(fake)
    fake.dismiss(asked.id)
    expect(await asked.outcome).toEqual({ status: "cancelled" })
  })

  test("a read that fails is retried inside the wait, not turned into a denial", async () => {
    const fake = await service({ hostPID: process.pid })
    const { id } = await fake.bridge.create({ sessionID: "session-1", title: "Ask", fields: FIELDS })
    fake.failReads(2)
    const controller = new AbortController()
    const outcome = fake.bridge.wait({ sessionID: "session-1", formID: id, signal: controller.signal })
    // The backoff (250 ms, 500 ms) outlasts the two failures, so the third read sees the
    // answer — the 5 s deadline that used to cancel the question here would not have.
    await pause(900)
    fake.answer(id, { q0: "no" })
    expect(await outcome).toEqual({ status: "answered", answer: { q0: "no" } })
  })

  test("a form the host no longer knows settles as failed instead of hanging", async () => {
    const fake = await service({ hostPID: process.pid })
    const controller = new AbortController()
    const outcome = await fake.bridge.wait({ sessionID: "session-1", formID: "gone", signal: controller.signal })
    expect(outcome.status).toBe("failed")
    expect(outcome.status === "failed" ? outcome.message : "").toContain("the form is gone")
  })

  test("the wait ends on the session's own bound", async () => {
    const fake = await service({ hostPID: process.pid })
    const asked = await asking(fake)
    // Aborting the wait is what the session's thirty-minute bound does.
    asked.abort()
    expect(await asked.outcome).toEqual({ status: "aborted" })
  })

  test("cancels the form with the message the turn leaves behind", async () => {
    const fake = await service({ hostPID: process.pid })
    const { id } = await fake.bridge.create({ sessionID: "session-1", title: "Ask", fields: FIELDS })
    await fake.bridge.cancel({ sessionID: "session-1", formID: id, message: "The session ended." })
    expect(fake.deletes).toEqual([{ id, message: "The session ended." }])
  })
})

describe("formSource", () => {
  test("keeps a working bridge and probes again after it stops working", async () => {
    const fake = await service({ hostPID: process.pid })
    const source = formSource({ file: fake.file, hostPID: process.pid })
    const first = await source()
    expect(first.forms).toBeDefined()
    // A surface that still answers is handed back without a second discovery.
    const second = await source()
    expect(second.forms).toBe(first.forms)

    // The service goes away and the next question fails on it. That marks the surface
    // unusable, which is what puts `question` back on the bridge for the next session.
    const bridge = first.forms
    if (bridge === undefined) throw new Error("the source handed back no bridge")
    fake.close()
    await expect(bridge.create({ sessionID: "session-1", title: "Ask", fields: FIELDS })).rejects.toThrow()
    const lost = await source()
    expect(lost.forms).toBeUndefined()
    expect(lost.disabled).toBe("no local OpenCode service is registered")
  })
})
