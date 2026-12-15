# Changelog

## 0.2.0 — 2026-12-15

### Added

- Planning delegation (experimental; Pi CLI 1.8.0 and 1.9.0 only):
  `planningDelegate` config with `mode` (`off`, `observe`, `active`), a
  delegate model, and budget, token, and timeout caps. A verified host may
  make one bounded side call on a classified planning turn and append its
  advisory to the outgoing primary request without touching the transcript;
  delegate usage is recorded separately from primary completions.
- Quota pressure: `quotaPressure` accepts `observe`/`active`; fresh,
  explicitly mapped allowance windows penalise exhausted accounts in the
  shared score, and structured exhaustion can use the configured backup
  once.
- Cache evidence: matched primary completions report normalised cache usage,
  and `/router explain` and the dashboard show the projection, the binding
  quota window, and the planning outcome.

### Changed

- Invalid `pi-router.json` values are validated (`policyModeError`) and the
  last good configuration is kept after a bad edit.
- Depends on `@231self/opencode-shared` 0.5.0 and `@231self/routing-core`
  0.2.0.

## 0.1.0 — 2026-12-09

### Added

- Initial release: the `router/auto` virtual model for Pi — hot-reloaded
  `pi-router.json` (legacy `models` / `settings.*` keys lift onto the
  shared config shape), per-turn pool resolution with the shared pricing
  and quality pipelines, the local judge, learned prefill ceilings, and
  the retry contract (one permitted backup, never a replay).
- `/router` commands: `status`, `policy`, `on`/`off`, `pool` (with
  `add`/`remove` and tab completion of catalog model names), `pricing`,
  `quality`, `timing`, `recent`, `explain`, `debug`, and `web`.
- One turn record per agent run in the shared turn log (host `pi`),
  feeding measured unit prices, `/router timing`, and the dashboard's
  consumption chart.
- The local dashboard is the shared OpenCode one — same server, page,
  and JSON builders — fed with Pi records only, with a repository footer.
