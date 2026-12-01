## ADDED Requirements

### Requirement: Resolve the pool per turn from the configured source

The extension SHALL resolve the routing pool on every user turn.
`pool.source: "list"` SHALL take the explicit refs (the legacy `models`
key included); `pool.source: "available"` SHALL take every model Pi can
dispatch to. `pool.include` globs SHALL force-add over the dispatchable
catalog and `pool.exclude` globs SHALL drop from either source. The
OpenCode filters SHALL then apply to the mapped entry: chat only, not
disabled, not deprecated, tools when `requireTools`, and context window
at least `minContext`. Refs that resolve to nothing SHALL be reported as
warnings by `/router pool` and SHALL NOT abort the turn.

#### Scenario: An explicit ref Pi cannot resolve

- GIVEN `models` contains `ghost/model`
- WHEN a user turn routes
- THEN the pool excludes it and the turn still completes
- AND `/router pool` shows `missing: ghost/model`

#### Scenario: An exclude glob beats an include glob

- GIVEN `pool.source` is `available`, `include` is `["cloud/fl*"]`, and `exclude` is `["cloud/flash"]`
- WHEN the pool resolves
- THEN `cloud/flash` is not a candidate

### Requirement: Price the pool with the shared precedence

Prices SHALL resolve in the OpenCode order: a configured plan, then the
public price table, then Pi's catalog entry. The unit price SHALL blend
the resolved rate card with this model's measured turn mix from the turn
log, and SHALL fall back to the published reference mix labelled as a
stand-in. A loopback base URL, a loopback provider base URL, or a
`latency.localProviders` entry SHALL mark the model local, and a local
model's unit price is zero — it burns no allowance.

#### Scenario: The public table outranks the catalog

- GIVEN the catalog prices a model at 0.1/0.4 and the cached table at 1/2
- WHEN the pool resolves
- THEN the entry's cost is the table's and its source says so

#### Scenario: Measured turns move the unit price

- GIVEN the turn log holds two turns on the model
- WHEN the pool resolves
- THEN the unit price is marked measured with the turn count as its basis

### Requirement: Quality is a manual override first, then the score table

`overrides[ref].quality` and `quality.overrides[ref]` SHALL take
precedence over the measured score table; otherwise the score table's
value and source SHALL fill in. Per-model `cost`, `contextWindow`,
`tools`, and `latencyMs` overrides SHALL reach the core entry.

#### Scenario: An override beats a published score

- GIVEN the score table scores the model 0.9 and `overrides` sets 0.42
- WHEN the pool resolves
- THEN the entry's quality is 0.42 with source `override`
