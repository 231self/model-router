# Routing cache economics

## Purpose

Help a router compare the cost of preserving the current prompt cache with the cost of starting on another model, using evidence the host can attribute to the session.

## ADDED Requirements

### Requirement: Attribute cache evidence to a request

The router SHALL use cache observations only when they match the serving model, provider scope, branch, and compatible prefix generation. It SHALL distinguish reported zero from missing counters, label configured assumptions, and honor an explicit zero cache-hit override.

#### Scenario: A usable cache observation replaces the estimated share

- **WHEN** the latest eligible completion for the pinned model has 20,000 fresh input, 75,000 read, and 5,000 write tokens on accounting that defines those buckets as disjoint
- **THEN** the next eligible route uses a 75% observed read share and labels its source as measured

#### Scenario: A zero filled in by the host has unknown provenance

- **WHEN** the counters are missing, use unknown accounting semantics, or could be zero placeholders
- **THEN** the router labels the configured share as assumed if eligible or prices the route conservatively without warm credit
- **AND** it does not report a measured zero or a confirmed cache hit

#### Scenario: A context or identity boundary invalidates evidence

- **WHEN** the provider's known TTL expires, the relevant prefix is invalidated, the branch changes, or the request resolves to another account scope
- **THEN** stale cache observations do not give the candidate warm credit

#### Scenario: Cache discount is explicitly disabled

- **WHEN** the user sets the cache-hit override to zero
- **THEN** an observed cache read does not restore the routing discount

### Requirement: Compare stay and switch trajectories

The router SHALL price each projected turn at its applicable context tier. It SHALL account for fresh input, output, cache reads, and cache writes when their pricing semantics are known. A candidate SHALL be eligible for warm pricing on later turns only when the provider or configured cache assumptions support reuse.

#### Scenario: A cold switch pays back after warming

- **WHEN** staying costs 0.048 USD per turn and switching costs 0.100 USD initially and 0.024 USD on each subsequent warm turn
- **THEN** the first projected break-even is turn four
- **AND** the display labels the prices and warm-up as estimates

#### Scenario: A projected context overflow rebuilds the cache

- **WHEN** a later projected turn crosses a context limit and the projection models a rebuild
- **THEN** the turn includes one rebuild using the applicable write price when available
- **AND** the prior turns keep their original prices and context sizes

#### Scenario: A provider supplies only ordinary input prices

- **WHEN** a provider has no reliable cache-write price or write billing rule
- **THEN** the projection uses ordinary input pricing for fresh input and labels the fallback
- **AND** it does not add a separate write surcharge

### Requirement: Require savings for a price-driven switch

In active mode, a price-driven switch from an eligible incumbent SHALL clear the configured savings margin over the bounded horizon. The check SHALL respect explicit user control and allow capability, failure, and quota policy to make independent decisions.

#### Scenario: A lower unit price fails to recover the switch cost

- **WHEN** an adequate incumbent is warm and the challenger would exceed its projected total over the horizon
- **THEN** the router keeps the incumbent for an otherwise price-driven decision and reports the cost comparison

#### Scenario: The incumbent cannot serve the turn

- **WHEN** a hard capability or context-fit check excludes the incumbent
- **THEN** the break-even check cannot keep the incumbent in the eligible pool

#### Scenario: A switch is explicitly allowed

- **WHEN** the user forces an eligible model or deliberately selects the existing switch-first mode
- **THEN** the cost comparison does not override that selection policy

### Requirement: Calibrate with comparable billable outcomes

When enabled, calibration SHALL use distinct, recent, attributable request pairs in the same billing unit and scope. It SHALL remain neutral until sufficient evidence exists, bound the adjustment, and disclose its source and sample size.

#### Scenario: Host-computed totals cannot serve as a bill

- **WHEN** the available samples are host estimates, subscription placeholders, zero-cost local runs, failed requests, or mixed-model aggregates
- **THEN** the adjustment stays neutral and inspection reports why

#### Scenario: Verified actual charges reveal a repeated estimation error

- **WHEN** enough distinct, comparable requests have a verified bill and a projection captured before dispatch
- **THEN** the router can apply a bounded per-model adjustment in active mode
- **AND** inspection shows the unadjusted estimate and calibration basis

### Requirement: Explain the projection without changing the route in observe mode

Existing inspection views SHALL display the cost basis, comparison horizon, and break-even result when available. Observe mode SHALL record the proposed decision alongside the applied decision.

#### Scenario: Observe mode disagrees with the existing chooser

- **WHEN** the cache-aware projection recommends a switch in observe mode
- **THEN** the existing chooser determines the applied model
- **AND** the proposed model and the reason for the difference are available locally

### Requirement: Apply the same economics in OpenCode and Pi

OpenCode V2 and Pi SHALL supply normalized cache observations and apply the shared cost decision when active. Equivalent observations, pricing, and policy SHALL yield equivalent recommendations. An adapter that cannot correlate a request SHALL identify the evidence as missing.

#### Scenario: Both hosts report equivalent usage

- **WHEN** OpenCode and Pi supply equivalent request-level cache counters, tiers, and policy
- **THEN** they report the same stay and switch estimates and break-even turn
- **AND** each adapter records the model its host actually dispatched

#### Scenario: An OpenCode turn spans different models

- **WHEN** a turn contains a failed attempt, provider failover, a summary, or a planning side call
- **THEN** OpenCode's routing observation comes from a correlated successful primary request and never from a mixed turn aggregate

#### Scenario: The host compacts before a downgrade

- **WHEN** OpenCode evaluates a hypothetical compacted context or either host applies compaction
- **THEN** the hypothetical evaluation cannot apply a model change or side call
- **AND** the actual post-compaction route uses the new context generation without stale cache credit
