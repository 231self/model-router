# model-router

Per-turn model routing and context management for **OpenCode V2** and
**Kilo**, plus a **Pi** adapter — five packages sharing one
pricing brain, one security gate, and one staged release pipeline.

| Package | Role |
|---|---|
| [`@231self/opencode-router`](packages/router) | Routes each turn to the best model from your pool (small local judge + deterministic floor), with pins, failover, subagent policy, a TUI `/router` surface, and a CLI. |
| [`@231self/routing-core`](packages/routing-core) | The host-neutral engine both adapters share: the WASM core, judge client, pricing/quality pipelines, pool resolution, and the dashboard server. |
| [`@231self/opencode-compaction`](packages/compaction) | Context management: the context optimiser, a priced compact/keep/delegate advisory (`/ctx`), and `/ctx here`. |
| [`@231self/pi-model-router`](packages/pi-router) | The Pi extension (`router/auto`): hot-reloaded config, pool editing commands, turn telemetry, and the dashboard. |
| [`@231self/opencode-shared`](packages/shared) | Shared runtime: cache-aware pricing/measurement, config/state host adapters, Kilo shim, model-ref semantics. Zero dependencies. |

```sh
opencode plugin add @231self/opencode-router
opencode plugin add @231self/opencode-compaction
```

## Pi (prototype)

[`packages/pi-router`](packages/pi-router) brings the same routing core to
[Pi](https://pi.dev) as the model `router/auto`, with the local judge, a
`/router` command set (pool editing with completion, pricing, quality,
timing), and the local dashboard. It publishes as
`@231self/pi-model-router` through the release pipeline; until the first
release it runs from a checkout of this repository:

```sh
cd /path/to/model-router       # a checkout containing packages/pi-router
bun install
```

After the first release the npm form works too:

```sh
pi install npm:@231self/pi-model-router@0.1.0
```

Create `~/.pi/agent/pi-router.json` listing the models to route between, then
start Pi with the extension:

```sh
pi -e "$PWD/packages/pi-router/src/index.js" --model router/auto
```

The file hot-reloads — edit it and the next turn picks it up. Inside Pi,
`/router recent` shows which model answered and why, `/router pool add`
edits the pool with tab completion, and
`/router web` opens the dashboard. Setup, configuration, and example output
are in [`packages/pi-router/README.md`](packages/pi-router/README.md).

## Local dashboard

`/router web` serves a dashboard on `127.0.0.1` — plan burn first, per-model
unit prices, consumption bars by day or hour, and the routing decisions
behind them. Every table sorts, filters, and searches; a decision line
expands to its reason. The command opens your browser; `/router web stop`
closes it.

Loopback only, and every response is an allow-list projection: counts,
sizes, prices, and labels — never prompt text, tool output, or credentials.
Both hosts serve this same dashboard: the Pi prototype's `/router web`
reads Pi decisions, Pi turns, and its pool snapshot only, and shows plan
cards when `billing` is configured in `pi-router.json`.

![The local dashboard: plan burn, spend by model with unit prices, and consumption bars](docs/assets/dashboard.png)

- User docs: [`packages/router/README.md`](packages/router/README.md)
- Architecture: [`docs/architecture.md`](docs/architecture.md)
- Benchmarks: [`docs/benchmarks/`](docs/benchmarks) (routing reports regenerated
  for 0.3.0; live compaction tolerance run still pending)
- Research: [`docs/paper/draft.md`](docs/paper/draft.md) — cache-aware
  compaction economics
- Releasing: [`docs/releasing.md`](docs/releasing.md) (CI stages over npm
  trusted publishing; a maintainer approves with 2FA)
- Designs: [`docs/specs/`](docs/specs), [`docs/superpowers/`](docs/superpowers)

Licensed Apache-2.0.
