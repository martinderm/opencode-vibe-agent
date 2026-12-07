// The desktop app's entrypoint (ARCHITECTURE §3.10, §3.11).
//
// A GUI entry is not a module the app imports: it is a prebuilt CommonJS bundle the app evaluates
// as text, once per window (`.upstream/opencode/packages/plugin/src/gui/host.ts`, `Host.resolve`,
// which looks for `gui-experimental` and accepts only a `.cjs`/`.js` file). So this file is hand
// written JavaScript with no build step and no `require` — the contract §3.10 defines is inlined —
// and it touches only the three host APIs a window has: the server client, the toast surface and
// the attention channel.
//
// A focused window shows a toast, in the corner of the window it is looking at. An unfocused one
// sends a system notification instead, which is what a user who is somewhere else needs, and the
// host shows one per id across every window. Nothing here is shown for an `info` notice: the
// server already wrote that line, and nothing is wrong with it.

/**
 * A Standard Schema that runs `check` and passes the value through. The server validates both
 * ends; this is the same contract in the shape the client carries, so a build that started
 * validating would find what it expected.
 *
 * @param {string} vendor - Who wrote the schema, for the host's diagnostics.
 * @param {(value: unknown) => string | null} check - The issue, or null when the value fits.
 * @returns {object} The schema.
 */
function standard(vendor, check) {
  return {
    "~standard": {
      version: 1,
      vendor,
      validate(value) {
        const issue = check(value);
        return issue === null ? { value } : { issues: [{ message: issue }] };
      },
    },
  };
}

/** Whether a value is a plain object: what every shape below starts with. */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The three things a notice can be, and the two worth interrupting someone for. */
const LEVELS = ["info", "warning", "error"];
const SURFACED = ["warning", "error"];

/** The title a notice carries when it does not bring one. */
const TITLE = "Vibe Agent";

/** How long a toast stays up: the error a user has to act on holds longer than a warning. */
const DURATION = { warning: 8000, error: 20000 };

/**
 * The toast tone and the notification tone for one level. The window's toast has no `warning`:
 * `error` is for something that failed, and a warning that only costs a guarantee is `default`.
 */
const VARIANT = { warning: "default", error: "error" };

/** The level of a notice, or null when the value is not one. */
function levelOf(value) {
  return typeof value === "string" && LEVELS.includes(value) ? value : null;
}

/**
 * Whether a value is a whole notice, as the event and the replay carry one. The bus delivers
 * what the server published without validating it here, so this is the only check between an
 * unexpected payload and a toast that says `undefined`.
 */
function isNotice(value) {
  if (!isObject(value)) return false;
  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (levelOf(value.level) === null) return false;
  if (typeof value.title !== "string" || typeof value.message !== "string") return false;
  return typeof value.at === "number" && Number.isFinite(value.at);
}

function checkNotice(value) {
  if (!isObject(value)) return "event must be an object";
  if (levelOf(value.level) === null) return "a notice's level is info, warning or error";
  return isNotice(value) ? null : "each notice must be a complete notice";
}

function checkPending(value) {
  if (!isObject(value) || !Array.isArray(value.notices)) return "output must be an object";
  return value.notices.every((entry) => isNotice(entry)) ? null : "each notice must be a complete notice";
}

/** The plugin's own RPC, as §3.10 defines it: one replay method and one live event. */
const RPC = {
  id: "opencode-vibe-agent",
  methods: {
    pending: {
      input: standard("opencode-vibe-agent", (value) => (value === undefined ? null : "the pending method takes no input")),
      output: standard("opencode-vibe-agent", checkPending),
    },
  },
  events: { notice: { schema: standard("opencode-vibe-agent", checkNotice) } },
};

/** Whether this window is the one the user is looking at. */
function focused() {
  if (typeof document === "undefined" || typeof document.hasFocus !== "function") return true;
  return document.hasFocus();
}

/** The toast this level earns, or null for a level that is a log line only. */
function toastFor(notice) {
  const variant = VARIANT[notice.level];
  if (variant === undefined) return null;
  return {
    title: notice.title.length > 0 ? notice.title : TITLE,
    description: notice.message,
    variant,
    duration: DURATION[notice.level],
  };
}

/** The system notification this level earns, or null for a level that is a log line only. */
function notificationFor(notice) {
  const variant = VARIANT[notice.level];
  if (variant === undefined) return null;
  return {
    id: notice.id,
    title: notice.title.length > 0 ? notice.title : TITLE,
    message: notice.message,
    variant,
  };
}

/**
 * Runs once per window. Shows what the server already reported, then every notice after that, on
 * the surface this window has: a toast while it has focus, a system notification while it does
 * not. The same notice is shown once, however many times it arrives.
 *
 * The client is read from `ctx` at every use, never captured: the host hands this window a new
 * one after its server restarts (`@opencode/plugin/dist/gui/core.d.ts`, `BaseContext.client`,
 * "read it where you call it"), and a captured client keeps rejecting. A subscription belongs to
 * the client it was made on, so a changed one is a subscription that stopped delivering.
 *
 * @param {object} ctx - The window's context.
 * @param {object} ctx.client - The client of the server that runs the plugin, re-read per call.
 * @param {object} ctx.toast - The window's toasts.
 * @param {object} ctx.attention - System notifications.
 * @param {AbortSignal} [ctx.signal] - Aborts when the plugin or the window goes away.
 * @returns {() => void} The cleanup: the subscription is dropped and nothing more is shown.
 */
function setup(ctx) {
  const shown = new Set();
  let stopped = false;
  const stoppedNow = () => stopped || (ctx.signal !== undefined && ctx.signal.aborted === true);

  const present = (notice) => {
    if (stoppedNow() || !isNotice(notice)) return;
    if (!SURFACED.includes(notice.level)) return;
    if (shown.has(notice.id)) return;
    shown.add(notice.id);
    if (focused()) {
      // The contract's own return value: a toast whose handle nobody here needs.
      ctx.toast.show(toastFor(notice));
      return;
    }
    const pendingNotification = notificationFor(notice);
    if (pendingNotification !== null) void ctx.attention.notify(pendingNotification);
  };

  /**
   * Shows what the server holds, for the client it is asked on. Not awaited: a window's setup
   * is synchronous, and the host shows what resolves whenever it resolves. A server that cannot
   * answer costs the replay, not the subscription — and one that answered late for a client the
   * window has since replaced is not the client to answer from next time.
   */
  const replay = (rpc) => {
    Promise.resolve()
      .then(() => rpc.pending())
      .then((answered) => {
        if (!isObject(answered) || !Array.isArray(answered.notices)) return;
        for (const notice of answered.notices) present(notice);
        attach();
      })
      .catch(() => {});
  };

  /** The client this window is listening on, and the way to stop listening on it. */
  let subscribed;
  let drop = () => {};

  /**
   * Listens on the client the window has now, and replays its log, whenever that is not the
   * client we are already listening on. Nothing in a window announces the change — `ctx.servers`
   * is the reactive reading, and a bundle with no owner of its own cannot subscribe to one — so
   * this runs wherever the window touches the stream: at setup, on every event that still
   * arrives, and once a replay resolves. `shown` is what keeps the overlap from showing twice.
   */
  const attach = () => {
    if (stoppedNow()) return;
    const client = ctx.client;
    if (client === subscribed) return;
    drop();
    subscribed = client;
    let rpc;
    try {
      rpc = client.rpc(RPC);
      drop = rpc.events.on("notice", (event) => {
        attach();
        present(event === undefined ? undefined : event.data);
      });
    } catch {
      // An unreachable server still hands out a client, one whose calls reject: there is
      // nothing to listen on yet, and the next touch asks again.
      subscribed = undefined;
      drop = () => {};
      return;
    }
    replay(rpc);
  };

  attach();

  return () => {
    stopped = true;
    drop();
  };
}

module.exports = { setup };
