## ADDED Requirements

### Requirement: One turn record per agent run

When an agent run ends, the extension SHALL append one record to the
shared turn log for host `pi` (`~/.local/state/omlx-router/pi/turns.jsonl`
unless `OMLX_ROUTER_STATE` points elsewhere) carrying the router, judge,
and core timing, the model that answered, the stop reason, the step
count, token counts, and cost. Records SHALL carry signals only — never
prompt text, message text, or tool output. A run that never started, a
disabled telemetry setting, or a failed write SHALL NOT produce a
partial record or affect the turn.

#### Scenario: The run becomes one record

- GIVEN an agent run where the router chose `p/model` in 12 ms with a 5 ms judge call
- WHEN the run ends
- THEN the log holds one record with `routeMs` 12, `judgeMs` 5, `model` `p/model`, and the run's token totals

#### Scenario: A failed step contributes no usage

- GIVEN an assistant message that ended with `stopReason: "error"` and usage
- WHEN the run ends
- THEN the record's finish is `error`
- AND its token counters are zero

#### Scenario: An unfinished run is superseded, not merged

- GIVEN a run whose end event never fired
- WHEN the next run for the same session starts
- THEN the stale record is dropped
- AND the new run's record contains only the new run's steps

### Requirement: The turn log feeds measurement and display

The turn log SHALL be the source for measured unit prices (`unitPrice`
blending), `/router timing` averages, and the dashboard's consumption
chart. Its session field SHALL match the decision records' session key so
`scope=session` narrows turns and decisions together.

#### Scenario: Scope narrows both

- GIVEN the dashboard is opened from a session with recorded turns
- WHEN the scope is set to this session
- THEN the chart and the decision table both show only that session's rows
