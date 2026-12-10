# Routing planning delegation

## Purpose

Let an OpenCode or Pi user get help from a stronger planning model on an eligible turn while keeping the existing primary model and its reusable context where practical.

## ADDED Requirements

### Requirement: Delegate only with a permitted model and brief

Delegation SHALL be opt-in and SHALL use an explicitly selected, eligible model for a classified planning turn. The delegate SHALL receive a bounded planning brief from permitted input, with its own deadline and output cap. It SHALL have no tools or inherited agent permissions.

#### Scenario: A configured planning turn qualifies

- **WHEN** an active delegation policy permits the chosen model and a planning turn meets the cost and capability criteria
- **THEN** the router can send one bounded planning request to that model
- **AND** the brief contains the latest user request and any extra text the user explicitly marked for delegation

#### Scenario: Prior history contains tool results and sensitive metadata

- **WHEN** the planning brief is built from a session with prior messages, tool calls, attachments, credentials, or provider metadata
- **THEN** those fields remain outside the request unless the user supplied permitted extra text through the delegation input
- **AND** structured tool blocks, host metadata, and credentials are excluded from automatic collection

#### Scenario: Delegation is disabled or only observed

- **WHEN** delegation is off, the user selected a fixed model, the configured candidate cannot handle the brief, or the mode is observe
- **THEN** no delegate call is made

### Requirement: Retain the primary model and reusable prefix

A successful delegation SHALL pass the bounded result as an ephemeral planning observation after the existing reusable prefix. The host SHALL use the permitted pinned model for the primary request. The router SHALL choose delegation only when the modeled extra request and added context are acceptable under the configured limits.

#### Scenario: The delegated plan fits the primary turn

- **WHEN** a successful planning response fits within the reserved primary context and the supported host hook can append it at the end
- **THEN** the primary model receives one bounded observation
- **AND** the preexisting reusable prefix and the pinned model are preserved

#### Scenario: The projected switch is preferable

- **WHEN** delegation exceeds its budget or the primary model cannot carry out the work with a plan
- **THEN** the ordinary routing decision remains available and the delegate is skipped

### Requirement: Recover from delegation failure without replay

Delegation SHALL attempt at most one side call per eligible user turn. On error, timeout, or an unusable result, routing SHALL use its precomputed ordinary decision if the user request is still active. Cancellation SHALL stop further dispatch.

#### Scenario: The delegate times out

- **WHEN** the delegate misses its deadline and the user request remains active
- **THEN** the router discards the late result and dispatches the ordinary route at most once
- **AND** inspection shows a timeout code without retaining the error text

#### Scenario: The user cancels while the delegate is running

- **WHEN** OpenCode or Pi cancels the active request
- **THEN** the delegate is cancelled where supported, its result is discarded, and the router does not start a primary request

### Requirement: Account for delegated usage separately

The router SHALL attribute delegate usage to the model and billing scope that served it. Inspection SHALL distinguish delegate and primary outcomes. Logs and dashboard responses SHALL contain only allowed fields such as model labels, estimates, usage counters, timing, and outcome codes.

#### Scenario: Both requests succeed

- **WHEN** a delegate produces a plan and the pinned model handles the primary response
- **THEN** total spend and quota include both requests exactly once
- **AND** the primary model's cache estimate uses only observations from the primary request

### Requirement: Execute the same delegation policy through each host

OpenCode V2 and Pi SHALL apply the shared stay/switch/delegate policy to eligible primary user turns and execute it only over verified public host paths. Title, compaction, tool continuation, retry, and auxiliary requests SHALL NOT schedule another delegate.

#### Scenario: OpenCode prepares a transient planning call

- **WHEN** the shared policy chooses delegation for an admitted OpenCode primary turn
- **THEN** a verified transient generation call targets the configured physical model with the permitted brief and no tools
- **AND** only the matched primary request gets the advisory text

#### Scenario: The host cannot enforce the contract

- **WHEN** the host lacks a supported generation, cancellation, usage attribution, or prefix-preserving append path
- **THEN** the ordinary route runs and inspection reports delegation unavailable for that host and path
