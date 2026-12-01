## ADDED Requirements

### Requirement: Pi router configuration reloads on change

The extension SHALL read `pi-router.json` whenever it routes a turn or
handles a command, and SHALL apply an edit on the next turn without
restarting Pi. The effective config SHALL be the file merged over the
shared router defaults, with the legacy `models` key mapped to the pool
list and `settings.*` lifted to the top level (top-level keys win). The
one key read at extension load is `thinkingLevels`.

#### Scenario: An edit applies on the next turn

- GIVEN `pi-router.json` lists one model
- WHEN the user adds a second model and sends the next prompt
- THEN the routing pool contains both models without restarting Pi

#### Scenario: A broken file does not empty the pool

- GIVEN a config that parsed on the previous turn
- WHEN the user saves invalid JSON
- THEN routing continues on the last good config
- AND the parse error is reported rather than swallowed

### Requirement: Unusable configuration is reported when the session opens

The extension SHALL validate the configuration when a session starts and
notify once per distinct problem set: unparseable model refs, refs absent
from Pi's catalog, an empty explicit pool, an unknown `pool.source`, and
a `backup` or `default` that is not `provider/model`. The same problems
SHALL be listed by `/router status`.

#### Scenario: A typo in a model ref

- GIVEN `models` contains `noslashatall`
- WHEN the session starts
- THEN the user is notified that the ref is unparseable
- AND `/router status` shows the same warning

#### Scenario: A resumed session does not re-notify

- GIVEN the same problems were already shown for this process
- WHEN a second session starts
- THEN no duplicate notification is shown

### Requirement: Disabling routing answers with the default model

Given `enabled: false`, `router/auto` SHALL return the configured default
(or the first dispatchable model) for every request and SHALL NOT call
the routing core or the judge. `/router on` and `/router off` SHALL
persist the flag.

#### Scenario: Routing off

- GIVEN `enabled` is false
- WHEN the user sends a prompt through `router/auto`
- THEN the default model answers
- AND no decision is recorded by the core
