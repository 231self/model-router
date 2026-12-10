# Routing loop recovery

## Purpose

Recognize repeated failed tool attempts within a routed session and give the router one bounded opportunity to use a more capable model on subsequent work.

## ADDED Requirements

### Requirement: Detect repeated failed attempts

OpenCode V2 and Pi SHALL count distinct failed executions of the same tool action from structured host events. The count SHALL be scoped to the active branch and run, with duplicates, approvals declined by the user, aborts, and ambiguous results excluded.

#### Scenario: The same action fails repeatedly

- **WHEN** three distinct executions of the same action fail consecutively in one run
- **THEN** the next eligible route receives the existing repeated-failure escalation signal

#### Scenario: Success or an unrelated action interrupts a streak

- **WHEN** a successful result or a different tool action arrives between failures
- **THEN** those failures do not combine into one streak

#### Scenario: Late or duplicated events arrive

- **WHEN** a host repeats a result event, changes branches, or delivers an event from a superseded run
- **THEN** the current count cannot be increased by it

### Requirement: Escalate at a host-supported request boundary

The router SHALL attempt escalation only before the next dispatch at a supported boundary. It SHALL choose an eligible, more capable configured model when available and apply the existing manual and hard capability constraints.

#### Scenario: Pi supports a compatible continuation switch

- **WHEN** the failure threshold is reached and the host can continue safely on an eligible stronger model
- **THEN** the router selects that model for the next model request
- **AND** the existing tool results remain in the transcript and no completed action is replayed

#### Scenario: Pi cannot switch on the continuation

- **WHEN** the host version or transcript makes a continuation switch unsupported
- **THEN** the host completes or ends the current run through its normal path
- **AND** the router may use the pending escalation on the next eligible user request in that branch
- **AND** the pending escalation expires on progress, branch replacement, or the configured validity limit

#### Scenario: The user has selected a fixed model or no candidate qualifies

- **WHEN** a manual selection governs the request or every stronger candidate fails the hard gates
- **THEN** the router keeps the existing permitted route and reports why escalation was skipped

### Requirement: Bound recovery and disclose the outcome

A run SHALL receive at most one router-triggered loop escalation. The feature SHALL report its reason, mode, and target through existing inspection views, with only safe counts and identifiers retained.

#### Scenario: Failure continues after escalation

- **WHEN** the replacement model encounters the same tool failure again
- **THEN** the router starts no second escalation and leaves further handling to the host

#### Scenario: Recovery is in observe mode

- **WHEN** a repeated failure would trigger an escalation in observe mode
- **THEN** the router records a proposed action without changing the model dispatched by the host

### Requirement: Preserve host scope and baseline recovery

OpenCode V2 and Pi SHALL invoke the same escalation policy for equivalent signals. The adapters SHALL isolate failures and escalation budgets by execution scope and preserve the legacy route when the new policy is disabled.

#### Scenario: A subagent encounters a loop in OpenCode

- **WHEN** a child session crosses the failure threshold
- **THEN** its next eligible request can escalate subject to its own policy
- **AND** the parent and sibling sessions retain their model and failure state

#### Scenario: The new policy is disabled

- **WHEN** an existing OpenCode configuration runs with loop recovery off
- **THEN** the existing tool-name counter and escalation behavior continue to apply
