# Changelog

## 0.2.0 — 2026-12-15

### Added

- `cache-evidence.js` — request-level cache accounting (`normalizeCacheUsage`,
  `cacheReport`, `cacheLine`) for physical requests only, with explicit
  disjoint/inclusive semantics and reported/host provenance; aggregate turn
  records never count as cache evidence.
- `quota-evidence.js` — `attachQuotaEvidence`, `usedInWindow`, and `quotaLines`
  for explicitly mapped, freshness-bound allowance snapshots.
- `quota-retry.js` — structured exhaustion detection (`quotaRejection`),
  scope blocks (`ExhaustedScopes`), and same-provider backup qualification
  (`scopedBackup`).
- `tool-streak.js` — process-keyed, HMAC tool-action fingerprints for repeated
  failures, bounded in nodes, depth, and bytes.
- `charge-calibration.js` — bounded calibration of estimates from verified
  provider charges only.
- `planning-brief.js` and `redaction.js` — clamped planning limits, rejection
  of secret-shaped briefs, and advisory text for the planning delegation
  boundary.
- `wasm.js` — `supportedConfig` gates each configuration mode on the core's
  probed capabilities (`kind: "capabilities"`).
- Rebuilt `dist/core.wasm` (ABI 1, additive): `cache.compare` break-even
  queries, the quota score term, repeated-failure recovery, and the planning
  recommendation.
- `web-data.js` carries cache and quota evidence for the dashboard.

### Changed

- Depends on `@231self/opencode-shared` 0.5.0.

## 0.1.0 — 2026-12-09

### Added

- Initial release, extracted from `@231self/opencode-router` so the Pi
  extension can depend on the engine without pulling the OpenCode host
  adapter: `judge.js`, `wasm.js` (with `dist/core.wasm`), `pricing.js`,
  `quality.js`, `pool.js`, `web.js` + `web-data.js` with the `web/`
  dashboard assets, and `format.js` (duration, path, and timing-section
  formatters shared by every host's commands).
- Host-neutral by construction: depends only on
  `@231self/opencode-shared`, contains no host hooks, TUI, or CLI.
