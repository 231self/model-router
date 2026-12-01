## MODIFIED Requirements

### Requirement: Inspect router configuration and decisions in Pi

Pi SHALL expose discoverable router commands. Read-only commands
(`status`, `pool`, `pricing`, `quality`, `timing`, `recent`, `explain`,
`debug`) SHALL read the configuration fresh, SHALL NOT make model or
judge requests, and SHALL show what routing will do next. `status` SHALL
list the effective policy, judge, pool, catalog size, config path, and
every config warning.

#### Scenario: The Pi model selector and router pool differ

- GIVEN a model enabled in Pi but absent from `pi-router.json`
- WHEN the user runs `/router pool`
- THEN that model is not shown as a routing candidate
- AND the view explains where to edit the pool

#### Scenario: No decision has been recorded

- WHEN the user runs `/router recent` on a fresh installation
- THEN the view explains that there are no decisions yet
- AND the user can find the available commands through `/router help`

#### Scenario: A config warning is visible

- GIVEN `models` contains an unparseable ref
- WHEN the user runs `/router status`
- THEN the warning is listed with the config path

### Requirement: Edit the pool from a command

`/router pool add <ref>` and `/router pool remove <ref>` SHALL validate
the ref against Pi's catalog, write `pi-router.json` atomically (editing
the legacy `models` key when that is where the list lives), and re-resolve
the pool to report what actually happened. Under `pool.source:
"available"`, where there is no list to edit, a removal SHALL write an
exact `pool.exclude` entry and an add SHALL clear a previous exclusion.
Both commands SHALL take effect on the next turn without a restart.
Argument autocompletion SHALL offer the subcommands, the catalog's model
names after `pool add`, and the pool's refs after `pool remove`.

#### Scenario: Add a model that is in the catalog

- GIVEN `pi-router.json` has no pool yet
- WHEN the user runs `/router pool add provider-a/model-a`
- THEN the file gains the ref
- AND the confirmation says it is in the pool and effective next turn

#### Scenario: Add a model Pi does not know

- WHEN the user runs `/router pool add ghost/model`
- THEN the command reports that the ref is not in Pi's catalog
- AND the file is unchanged

#### Scenario: Tab completes a catalog name

- GIVEN the cursor after `pool add `
- WHEN the user presses Tab
- THEN catalog model names are offered
- AND selecting one completes the whole argument

### Requirement: Change policy and routing state from a command

`/router policy <cost|quality|latency>` SHALL persist the preset and
take effect on the next turn; an unknown name SHALL list the presets and
change nothing. `/router off` SHALL make `router/auto` answer with the
default model, `/router on` SHALL restore routing.

#### Scenario: Switch policy live

- GIVEN the policy is `cost`
- WHEN the user runs `/router policy quality`
- THEN the file says `quality`
- AND the next routed turn scores with the quality preset
