# Add Pi router feature port (config, pool, turns, commands, dashboard)

## Why

The Pi prototype routed each turn but stayed a slice of the OpenCode
router. The pool was a hand-written list read once at startup, so editing
it meant editing JSON and restarting Pi. Prices came only from Pi's own
catalog, so a model Pi prices at zero won the cost term for free; unit
prices were published stand-ins because nothing recorded the user's real
token mix. Pool edits had no command surface, and the dashboard was a
single inline HTML page — no charts, no tables, none of the OpenCode
dashboard's request rejections.

## What Changes

1. `pi-router.json` hot-reloads: it is re-read whenever the router routes
   or a command runs, and edits apply on the next turn. Legacy keys
   (`models`, `settings.*`) lift onto the shared config shape, so `policy`,
   `pin`, `limits`, `quality`, `pricing`, and `billing` mean the same here
   as in the OpenCode plugin. An unusable config is notified once when the
   session opens and shown by `/router status`; a broken file keeps the
   last good config instead of emptying the pool.
2. The pool resolves per turn: `list` or `available` source,
   `include`/`exclude` globs, the `minContext`/`requireTools` filters,
   prices resolved plan → public table → catalog, unit prices blended
   from the measured turn mix, quality scores under per-model overrides,
   and loopback providers marked local.
3. One turn record per agent run is appended to the shared turn log for
   host `pi`. That log is what makes unit prices measured and feeds
   `/router timing` and the dashboard's consumption chart.
4. Commands gain pool editing (`add`/`remove`, tab-completing catalog
   model names), `policy`, `on`/`off`, `pricing`, `quality`, `timing`,
   `explain`, and `debug`.
5. The dashboard becomes the shared OpenCode dashboard — same server,
   page, and JSON builders — fed with Pi records only, with a repository
   footer for contributing and filing issues. The shared server gains
   Host, `sec-fetch-site`, and method rejections, which both hosts now
   enforce.

Not ported, on purpose: compaction stays native to Pi, there is no plan
wizard or judge download helper, and host-favorites pooling does not
apply (Pi has no favorites file). OpenCode routing behaviour is unchanged;
the router package's additive changes are the decision-detail fields and
the dashboard's new request rejections.

Status: implemented and verified. This proposal remains local and untracked.

## Capabilities

### New Capabilities

- `pi-router-config`: live configuration with fail-fast validation.
- `pi-router-pool`: per-turn pool resolution with the shared pricing and quality pipeline.
- `pi-router-turns`: per-run turn records in the shared turn log.

### Modified Capabilities

- `pi-router-commands`: pool editing, policy control, and diagnostics.
- `pi-router-web`: the shared dashboard with a repository footer.

## Impact

Implementation lives in `packages/pi-router` (config, pool, telemetry,
commands) plus additive changes to `packages/routing-core` (`web.js`,
`web-data.js`, `web/` — extracted from `packages/router` as the
host-neutral engine both adapters depend on). The published packages'
routing behaviour is unchanged; the dashboard server now rejects
non-loopback Host headers, cross-site fetches, and writes. Tests:
`bun test` (559), the real-Pi mock suite (15 scenarios), the failover e2e
(8 scenarios), and `bun run check` all pass.
