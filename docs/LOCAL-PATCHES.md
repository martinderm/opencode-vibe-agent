# Local patches

This fork carries a small patch series on top of `upstream/main` 0.5.1. Upstream
prose (README, CHANGELOG, ARCHITECTURE) stays as close to upstream as possible;
the local behavior is documented here.

## Security and redaction

- `sanitize` redacts passwords in URL userinfo (`scheme://user:password@host`),
  named/query credentials, long opaque tokens and key-shaped tokens.
- `sanitizePreservingPaths` keeps Windows drive paths (including token-shaped
  blob names) verbatim for diagnostics while still redacting URL credentials,
  named secrets and non-path tokens. A preserved path stops at whitespace,
  punctuation and `: ? * =`, so attached query or named credentials cannot ride
  along; POSIX paths and bare slash tokens stay under the ordinary token rule.
- ACP `translate()` always builds its Error messages with `sanitize()`. The raw
  child diagnostic is kept off the Error object in a private `WeakMap`
  (`diagnosticText`) and re-read only by the discovery boundary.

## Discovery diagnostics

- `discovery.failed` and `catalog.empty` notices append `discoveryContext`:
  the profile directory, Vibe home, catalog cache, plugin temp directory,
  settings file and plugin log file, so a Windows access denial names what to
  repair.
- An unexpected defect in the refresh itself reports `refresh.failed` (with
  those paths) instead of disappearing into the flight.

## Dependency pins

- `@opencode/client`, `@opencode/plugin` and `@opencode/schema` are pinned to
  exact 2.6.7, and `@ai-sdk/provider` to exact 3.0.19, with `bun.lock` matching.
  Upstream 0.5.1 pins the three OpenCode packages to 2.6.0 and the provider to
  3.0.8.
