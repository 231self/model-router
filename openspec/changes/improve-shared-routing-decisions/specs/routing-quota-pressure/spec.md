# Routing quota pressure

## Purpose

Help routing preserve a finite allowance when the current subscription window is close to exhaustion. Keep the estimate tied to its billing scope and evidence.

## ADDED Requirements

### Requirement: Establish a scoped quota window

The router SHALL accept fresh quota observations with an identified billing scope, unit, and window. It SHALL infer local usage only for explicitly configured limits and attributable observations. Unknown, stale, ambiguous, or noncomparable values SHALL leave routing pressure neutral.

#### Scenario: An authoritative window is available

- **WHEN** a trusted source reports used and total credits for a known account and window
- **THEN** every model covered by that allowance references the same window
- **AND** the dashboard labels the source, timestamp, and reset or window basis

#### Scenario: Only an incomplete usage history is available

- **WHEN** the configured window reaches beyond the usable log or another client can spend the allowance and its usage is unavailable
- **THEN** the router does not present the local history as the account balance
- **AND** routing pressure stays neutral unless a fresh authoritative observation is available

#### Scenario: Limits overlap

- **WHEN** a model's account has both a short rolling window and a longer allowance
- **THEN** each known window is evaluated independently
- **AND** unknown windows are displayed as unknown without a guessed capacity or reset

### Requirement: Prefer to conserve constrained quota

When enabled, the router SHALL apply a bounded score adjustment based on a candidate's projected draw on each applicable window. It SHALL keep actual spend, plan cost estimates, quota units, and the adjustment separate.

#### Scenario: An adequate candidate uses a less constrained allowance

- **WHEN** two otherwise comparable eligible models would consume allowances under different pressure
- **THEN** the quota adjustment favors the less constrained route
- **AND** inspection shows the window and the adjustment that influenced the choice

#### Scenario: The route uses no metered plan

- **WHEN** a candidate is an unmetered local model or pay-as-you-go without a configured usage cap
- **THEN** it receives no subscription-window penalty

#### Scenario: Planning pressure should be advisory

- **WHEN** the only caps available are estimates or the adjustment is in observe mode
- **THEN** pressure does not block the only usable model or override explicit model selection
- **AND** observe mode does not change the applied decision

### Requirement: Bound recovery after confirmed quota exhaustion

When quota-aware routing is active, the router SHALL recognize a host-supported explicit quota exhaustion event for the affected scope. Any same-turn retry SHALL use an explicitly configured eligible backup outside that scope and the applicable host's pre-output and pre-tool retry contract.

#### Scenario: The host permits one safe backup attempt

- **WHEN** a structured quota error arrives before response output or tool execution and Pi requests a retry or OpenCode's verified retry hook can dispatch the backup
- **THEN** the router may choose the configured eligible backup once
- **AND** it records the reason with a safe code

#### Scenario: A provider sends an ambiguous rate limit or responds late

- **WHEN** the error is a generic rate limit, the host offers no retry, or output or tools have already started
- **THEN** the router neither treats it as a confirmed empty window nor launches a replay
- **AND** the host surfaces its normal outcome

### Requirement: Apply shared quota policy across hosts

OpenCode V2 and Pi SHALL use the same quota scoring rule for equivalent evidence. Any consumption from more than one host SHALL be combined only with verified shared allowance identity, compatible units, and deduplicated requests.

#### Scenario: OpenCode redirects after quota exhaustion

- **WHEN** an eligible OpenCode retry has a selected same-provider backup outside the exhausted scope
- **THEN** the adapter applies the backup through the supported model-resolution hook
- **AND** an eligible cross-provider backup uses the supported session model switch before the retry

#### Scenario: Pi and OpenCode consume the same allowance

- **WHEN** records from both hosts are proven to share one billing scope and cover the same configured allowance
- **THEN** the shared quota observation counts each attributable request once
- **AND** a second source claiming the same request does not increase the pressure
