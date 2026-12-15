# Acceptance rig

`run-acceptance.mjs` boots a real OpenCode server against a real `vibe-acp`, copies the plugin's `src/` and
`node_modules/` into a scratch run directory, drives a scenario, and prints a per-assertion verdict plus a JSON
artifact under `<out>/<label>-<timestamp>/`. It never writes to the plugin worktree.

Node builtins only — no install step.

```bash
node tools/acceptance/run-acceptance.mjs --target real --vibe-home real \
  --plugin-root <worktree> \
  --vibe-acp <path-to-vibe-acp> \
  --model vibe-agent/<explicit catalog id> \
  --label <name> --out <run-dir> --deadline-ms 205000 --port 4790
```

| Flag | Effect |
|---|---|
| `--target real` | real OpenCode host instead of the in-repo fake |
| `--vibe-home real` | read the user's profile instead of a pinned dead-port provider |
| `--park-only` | stop after the park leg (exactly one live prompt) |
| `--child-hold-ms` | how long the scripted child stays silent |
| `--deadline-ms` | hard stop for the whole run |
| `--port` | server port; confirm it is free before starting |

The mode that materialized a 3.1.5 vibe-acp is gone: this build refuses anything below 3.2.2, so a
3.1.5 compatibility smoke would test a runtime the release will not run. Choose the binary with
`--vibe-acp`.

`live-session.mjs` is the other rig: one real OpenCode server, one real prompt, real children.
It refuses to start unless `--model` and `--child-model` are in its `ALLOWED_MODELS` table, which
is the owner's model budget for live runs. It writes `plugin-stderr.log` by importing the plugin
copy through a tap wrapper, because `opencode serve` does not forward a plugin's console output.

Budget one delegation prompt plus the wake turns it provokes. Do not retry with a second prompt.

Traps already encoded here, do not undo them: the wake-prompt census snapshots each prompt at first observation
(vibe-acp vacuums its journal segments, so a collect-time read sees only the last turn), and `/api/provider` is not a
success signal — `session.execution.failed` with `provider.no-route` is.
