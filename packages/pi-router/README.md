# Pi router (prototype)

This extension registers the model `router/auto` in [Pi](https://pi.dev).
For each user turn it asks the router's WASM core which model in your list
should answer, and Pi sends the request to that model's provider. Tool
follow-ups keep the model that started the turn.

It publishes as `@231self/pi-model-router` through the repository's
release pipeline (see [`docs/releasing.md`](../../docs/releasing.md)); the
instructions below run it from a checkout, which needs no release.

## Install

You need Pi (tested with 1.5.2 and 1.8.0) and [Bun](https://bun.sh).

**From npm** — after the release that first publishes it:

```sh
pi install npm:@231self/pi-model-router@0.1.0
```

or list it in the `extensions` array of `~/.pi/agent/settings.json` (or
`$PI_CODING_AGENT_DIR/settings.json`):

```json
{
  "extensions": ["npm:@231self/pi-model-router@0.1.0"]
}
```

**From a checkout:**

```sh
cd /path/to/model-router       # a checkout containing packages/pi-router
bun install
```

`bun install` links the workspace packages. The compiled core
(`packages/routing-core/dist/core.wasm`) is committed, so no Rust toolchain is
needed. Rebuild it with `bun run build:wasm` only if you change the core.

Load the extension one of two ways.

**For a single run**, pass its absolute path:

```sh
pi -e /path/to/model-router/packages/pi-router/src/index.js
```

**For every run**, add that same absolute path to the `extensions` array in
`~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`). Keep
the rest of the file as it is:

```json
{
  "extensions": [
    "/path/to/model-router/packages/pi-router/src/index.js"
  ]
}
```

Check that Pi sees it:

```sh
pi --list-models | grep router
```

```
router                 auto                  0        0        yes       yes
```

## Configure the pool

Create `pi-router.json` in the same agent directory. List the models you
want the router to choose from, using the IDs shown by `pi --list-models`:

```json
{
  "models": ["provider-a/model-a", "provider-b/model-b"],
  "default": "provider-a/model-a",
  "backup": "provider-b/model-b",
  "policy": "cost",
  "judge": {
    "enabled": true,
    "model": "auto",
    "baseURL": "http://127.0.0.1:1234/v1",
    "timeoutMs": 4000
  }
}
```

- `models` is the routing pool (written as `pool.models` in newer files).
  It is independent of Pi's model selector: enabling a model in Pi does not
  add it here. With `"pool": { "source": "available" }` the router instead
  considers every model Pi can dispatch to, and `pool.include` /
  `pool.exclude` glob patterns add or drop models from either source.
  `pool.minContext` and `pool.requireTools` filter the pool the same way
  the OpenCode plugin's does.
- `default` answers direct requests and is used when the core cannot choose.
- `backup` is tried only when Pi surfaces an eligible retry.
- `policy` is `cost` (the default), `quality`, or `latency` — change it
  live with `/router policy`.
- `judge` is the local classifier. The expected setup is an OpenAI-compatible
  server at `http://127.0.0.1:1234/v1` and `model: "auto"`. The router discovers
  the model from `/v1/models`; it does not need a Pi `models.json` entry or a
  slot in the answering pool. The judge is disabled for
  non-loopback URLs, and routing continues if it fails or times out.
- `pricing`, `quality`, `billing`, `pin`, and `limits` use the same keys
  as the OpenCode plugin ([`docs/configuration.md`](../../docs/configuration.md)):
  the public price table, the measured quality scores, and your plan's
  rates all feed the cost term, and a loopback provider is priced as local
  — it burns no allowance.
- Per-model tweaks live under `overrides`, keyed by `provider/model`:
  `{ "quality": 0.9, "cost": { "input": 0.1, "output": 0.2 }, "latencyMs": 400 }`.

The file is re-read whenever it changes: edit it and the next turn picks it
up, no restart. (`thinkingLevels` is the one key read at extension load.)
`/router status` shows the effective configuration and warns about anything
the router cannot use; a problem worth knowing about is also notified when
the session starts.

## Use it

After `/reload`, open `/model`. If the picker shows **scoped**, press Tab for **all**, search for `router/auto`, and select it. To keep it in the scoped list, enable it with `/scoped-models`. Leave it out of the router's answering pool. To check registration separately, `pi --list-models router` should list provider `router`, model `auto`.

You can also select it from the command line:

```sh
pi --model router/auto
pi --model router/auto -p "Say hi."
```

Then ask normally. To see what the router did:

| Command | Shows |
|---|---|
| `/router help` | The command list |
| `/router status` | Policy, judge, pool, config warnings, last decision |
| `/router policy <name>` | Set `cost`/`quality`/`latency` — live from the next turn |
| `/router on` / `/router off` | Route, or answer with the default model |
| `/router pool` | The resolved pool with prices, quality, and unit price |
| `/router pool add <model>` | Add a model; tab-completes catalog names |
| `/router pool remove <model>` | Drop a model; tab-completes the pool |
| `/router pricing [refresh]` | Per-million prices and where they came from |
| `/router quality [refresh]` | The quality score table and its cache age |
| `/router timing [n]` | Judge vs model vs tool time per turn |
| `/router recent [n]` | The last decisions and their scores |
| `/router explain` | Why this session's last turn chose its model |
| `/router debug` | Config, paths, judge, last decision |
| `/router web` | Opens the local dashboard and prints its URL |
| `/router web stop` | Closes the dashboard |

`/router pool add` and `/router pool remove` edit `pi-router.json` for you
and take effect on the next turn; both complete model names with Tab.
Under `pool.source: "available"` a removal is written as an exact
`pool.exclude` entry (there is no list to edit), and an add clears a
previous exclusion.

`/router recent` prints one line per decision, then the candidate scores:

```
provider-a/model-a · first-turn · judge fresh
  Scores: provider-a/model-a: 0.53, provider-b/model-b: 0.41
```

`judge` is `fresh` (a new verdict), `cached` (a reused verdict), `skipped`
(the core did not ask), or `failed` (the call did not return a verdict).
A fresh verdict does not force a model switch: the core still scores the
pool, and two models with the same score are separated by price, context
size, then model name.

The dashboard is the same local dashboard the OpenCode plugin serves —
headline summary, spend and consumption charts, pool unit prices, and the
filterable decision table — fed with Pi records only: Pi turns, Pi
decisions, and the pool as it was when you opened it. Expanding a decision
shows the classification, the routing reason, judge outcome and timing,
the estimated input, and the candidate scores. A footer links to the
[repository](https://github.com/231self/model-router) to contribute or
report an issue. Plan cards appear only if you configure `billing` in
`pi-router.json`. Opening it changes no OpenCode state.

## What gets recorded

Decisions go to `pi-router-decisions.jsonl` in the agent directory, plus one
previous segment. Each segment is capped at 512 KiB. Records hold signals:
model labels, scores, classification, timings, and token counts. They never
hold prompt text, assistant text, tool output, credentials, or provider error
text. A logging failure never stops a turn.

Turns go to the shared turn log (`~/.local/state/omlx-router/pi/turns.jsonl`,
or `$OMLX_ROUTER_STATE`): one record per agent run with the router and judge
timing, the model that answered, token counts, and cost. That log is what
makes unit prices *measured* instead of published stand-ins and what feeds
the dashboard's consumption chart. It holds signals only — never prompt,
message, or tool text.

Missing values stay unknown. A zero reported by Pi is not proof that the
provider reported zero, because Pi fills in some counters itself.

If Pi is killed hard, a `pi-router-decisions.jsonl.lock` file can be left
behind. Close every Pi process using that directory before removing it.

In a development checkout the shared `economics.quotaPressure` setting also
accepts `observe` or `active` (default `off`). Only fresh, explicitly mapped
allowance windows affect the score. `/router explain` shows the binding window.
See [configuration](../../docs/configuration.md#optional-routing-economics-development-checkout).

### Optional planning call (development checkout)

Set `planningDelegate` in `pi-router.json`. Start with `observe`: the router
can recommend a call, but sends nothing. `/router explain` shows the decision.
Replace `example/strong-planner` with an authenticated physical model in your
pool. Change `mode` to `active` only if that provider may receive the latest
user request and bill for a separate call. Set it to `off` to stop.

```json
{
  "planningDelegate": {
    "mode": "observe",
    "model": "example/strong-planner",
    "maxExtraUsd": 0.01,
    "maxInputTokens": 1024,
    "maxOutputTokens": 128,
    "timeoutMs": 3000,
    "cacheTtlMs": 60000
  }
}
```

Dispatch is qualified for Pi CLI 1.8.0 and 1.9.0. Other versions and embedded
SDK hosts keep the ordinary route. Pi delegates only on a classified planning turn when the ordinary route
already keeps the pinned model. Both models must use `openai-completions`,
with flat known rates and quality estimates; the delegate must be stronger
and non-reasoning. The immediately previous matched primary completion must
have reported cache reads within `cacheTtlMs` (at most five minutes). A plan
or mapped billing scope disables this path. The budget is an estimate at the
known rates, not a provider billing guarantee.

The side call gets plain user text, no history or tools. Attachments,
structured blocks and recognized credential patterns make the turn ineligible;
this filter cannot identify arbitrary confidential prose. A successful advisory
is appended to the outgoing primary request, not written to session history.
If the call times out or fails, Pi uses the ordinary primary without a note.
Delegate token counts are recorded separately from primary completions.

## Limits

- Compaction is not ported: Pi's own compaction is untouched, so the
  dashboard has no compaction advisory and there are no compaction
  controls. Plan projections work when you write `billing` into
  `pi-router.json`, but there is no interactive plan wizard.
- The OpenCode-only surfaces stay in OpenCode: subagent policies, the
  judge download helper, and host-favorites pooling.
- In Pi 1.5.2 an HTTP 200 oMLX prefill stream error ends the turn without a
  retry, so the configured backup does not receive that request. The router
  records the failed size per model and keeps later turns of that size away
  from it. That is an estimate, not a guarantee.
- Routing can send requests to any provider in your pool. Check its billing
  and credentials first. The judge itself must be on a loopback address.

## Tests

```sh
bun test packages/pi-router      # adapter, config, pool, telemetry, commands
bun run test:e2e:pi              # real Pi against loopback mocks
```

The end-to-end suite uses an isolated agent directory and mock providers on
`127.0.0.1`. It makes no paid calls.
