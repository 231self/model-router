# Implementation checklist

## 1. Live configuration

- [x] 1.1 `config.js`: re-read `pi-router.json` on a stat (path + mtime + size key), merge over the shared `DEFAULT_CONFIG`, lift legacy `models` and `settings.*`. Test hot reload, last-good-on-invalid, legacy lifting, and `saveRaw`/`editExplicitList` round-trips.
- [x] 1.2 Fail-fast validation: unparseable refs, refs missing from Pi's catalog, empty explicit pool, unknown `pool.source` — notified once per distinct problem set at `session_start` and listed by `/router status`.
- [x] 1.3 `enabled: false` short-circuits routing to the default model; `/router on` and `/router off` write it.

## 2. Pool and pricing pipeline

- [x] 2.1 `pool.js`: per-turn resolution — `list` (explicit refs, legacy `models`) or `available` (dispatchable catalog), `include`/`exclude` globs, then the OpenCode filters (chat, enabled, not deprecated, `requireTools`, `minContext`) on the mapped entry. Missing refs surface as warnings in `/router pool`.
- [x] 2.2 Prices resolve plan → public table → Pi's catalog via the shared `resolveCost`; the unit price blends the resolved rates with the measured turn mix and falls back to the reference mix, labelled a stand-in. Pi's `cacheRead`/`cacheWrite` cost shape maps onto tier entries, including long-context tiers.
- [x] 2.3 Quality: per-model `overrides` win, then the measured score table; loopback base URLs and `latency.localProviders` mark a model local.
- [x] 2.4 `refreshPricingIfStale`/`refreshQualityIfStale` on load, skipped under `PI_OFFLINE=1`; pool inputs cached for 60 s.

## 3. Turn log

- [x] 3.1 `telemetry.js`: one record per agent run in the shared turn log
  (host `pi`) — router/judge/core timing, model, stop reason, steps,
  tokens, cost. Signals only. Test the full sequence, failed-step usage
  suppression, run supersession, and the disabled recorder.

## 4. Commands

- [x] 4.1 `status`, `policy`, `on`/`off`, `pricing [refresh]`,
  `quality [refresh]`, `timing`, `recent`, `explain`, `debug` — all read
  the config fresh, so they show what routing will do next.
- [x] 4.2 `pool add` / `pool remove`: validate against Pi's catalog,
  write `pi-router.json` atomically (honouring the legacy `models` key),
  re-resolve, and report what actually happened. Under `available`, a
  removal is an exact `pool.exclude` entry and an add clears it.
- [x] 4.3 Argument autocompletion: subcommands, catalog names after
  `pool add`, pool refs after `pool remove`.

## 5. Shared dashboard

- [x] 5.1 `/router web` starts the shared OpenCode server with a Pi data
  supplier: Pi turns, Pi decisions mapped through `toWebDecision`, the
  pool snapshot, `billing` when configured. `session_shutdown` and
  `/router web stop` close it.
- [x] 5.2 Decision detail gains judge outcome and timing, route timing,
  estimated input, and candidate scores (`web-data.js` `pickDecision`,
  additive for both hosts).
- [x] 5.3 Repository footer on the shared page: contribute, report an
  issue.
- [x] 5.4 `web.js` rejects non-loopback Host, cross-site fetches, and
  non-GET before touching a request; `close()` drops keep-alive sockets
  so `stop` really stops.
- [x] 5.5 e2e: page title and footer present, empty decisions view, 405
  on write, 403 on foreign Host, listener closed after stop.

## Verification notes (2026-12-09)

`bun test` 559 pass (new: config, pool, telemetry, command and
autocomplete tests). `bun run test:e2e:pi` 15/15 against real Pi 1.8.0 —
including a turn-log assertion in extension-discovery and the dashboard
contract. `bun run test:e2e:failover` 8/8 against a real OpenCode host.
`bun run check` green (fmt, clippy, rust tests, wasm build, security scan,
size gates). Host integration: clean `loading plugin`, no failures.

Fixture note: the e2e mocks are loopback, hence `local`. The helper sets
`pool.localCostZero: false` (the judge scenarios price real money) and
`limits.allowLocalForComplexity: 5` (the local-complexity gate would
otherwise drop both models on every judge-high verdict) — both documented
in the helper. `judge-high` failed without the second knob; that failure
is how the gate was found.
