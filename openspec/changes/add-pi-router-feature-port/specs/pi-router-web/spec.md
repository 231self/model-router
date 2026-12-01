## MODIFIED Requirements

### Requirement: View Pi router analytics in a local browser

`/router web` SHALL start the shared OpenCode dashboard — the same
server, page, and JSON builders the OpenCode plugin serves — fed with Pi
records only: Pi turns from the shared turn log, Pi decisions from the
agent directory, the resolved pool as a snapshot from the moment the
command ran, and `billing` only when configured in `pi-router.json`. No
OpenCode state, server, or settings SHALL be read or changed. The page
SHALL carry a footer linking to the repository to contribute or report an
issue. Expanding a decision SHALL expose its classification, routing
reason, judge outcome and timing, route timing, estimated input, and
candidate scores where recorded.

The server SHALL reject, before touching a request: a non-loopback
`Host` header (403), a cross-site `sec-fetch-site` (403), and any method
other than GET (405). Rows SHALL expose their recorded classification
and candidate ranking where available.

#### Scenario: Pi and OpenCode both have recent activity

- WHEN the user starts the Pi dashboard with `/router web`
- THEN it returns a local URL and shows only Pi activity
- AND no OpenCode server, state, or settings are changed

#### Scenario: The page is the shared page

- WHEN the dashboard loads
- THEN it carries the repository footer with contribute and issue links
- AND the decision detail shows judge outcome, timing, and candidate scores

#### Scenario: Unsupported requests and shutdown

- GIVEN the dashboard is running
- WHEN a request uses a non-loopback Host header, a cross-site fetch, or POST
- THEN it is rejected (403 or 405) and discloses no records
- WHEN the user runs `/router web stop` or the owning Pi session shuts down
- THEN the listener closes and further requests fail

#### Scenario: Pool and plans follow the config

- GIVEN `billing` is configured in `pi-router.json`
- WHEN the dashboard opens
- THEN the plan card shows that plan's burn
- AND the models card shows each pool model's unit price and basis
