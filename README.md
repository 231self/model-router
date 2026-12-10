# model-router

**Cache-aware, price-aware model routing, one turn at a time.** Choose a
pool of local and cloud models. A quick question can stay on a low-cost
model; a debugging turn that needs a larger context or stronger reasoning
can switch models mid-session.

A small local judge can classify the task. The router makes the decision:
it filters for requirements such as context size, tools, and vision, then
weighs estimated quality, cost, and latency according to your policy.
A lower price per token doesn't always mean a cheaper turn: staying on the
current model can reuse cached input that another model would have to process
at full price.

Use `/router explain` to see why a model was picked and `/router web` to
inspect recent decisions, model prices, and spend. Adapters are available
for **OpenCode V2**, **Kilo**, and **Pi**.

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

## Guided setup (Pi or OpenCode)

**Copy this prompt into Pi or OpenCode.** It installs the [setup skill](.agents/skills/model-router-setup/SKILL.md) and configures the router for the host you're using.

```text
Set up model routing for the host I'm using (Pi or OpenCode V2). If you
can't tell which host I mean, ask me. Configure only that host.

1. Install the model-router-setup skill. Use .agents/skills/model-router-setup/SKILL.md
   from the 231self/model-router checkout, or fetch that file from the main branch
   of https://github.com/231self/model-router. Copy it to
   ~/.agents/skills/model-router-setup/SKILL.md and read it now.
2. Check whether the router is already installed, including from a local checkout.
   If missing, use `pi install npm:@231self/pi-model-router` for Pi or
   `opencode plugin add @231self/opencode-router` for OpenCode. Don't install both.
3. List my available provider/model IDs. Ask which models to allow, which policy
   I prefer, and whether to use the local judge. For Pi, expect an OpenAI-compatible
   server at http://127.0.0.1:1234/v1 with judge.model set to "auto" in pi-router.json.
   The judge is separate from the pool; don't create a Pi provider for it.
   Show the proposed settings before applying them. Preserve my other settings and don't ask me to paste API keys.
4. Tell me when to run /reload in Pi or relaunch the OpenCode TUI. Don't close
   my session for me. In Pi, verify `pi --list-models router` lists `router  auto`.
   Open /model; if scoped, press Tab for all models, then select router/auto.
   Verify the approved answering pool with /router pool and /router status. In OpenCode, verify it in the /router menu.
5. After my next normal turn, show me how to use /router explain to check which
   model answered. Don't send a paid test request just to verify setup.
```

**Prefer to install the skill yourself?** From the repository root, run:

```sh
mkdir -p ~/.agents/skills/model-router-setup
cp .agents/skills/model-router-setup/SKILL.md ~/.agents/skills/model-router-setup/
```

Start a fresh session and ask “Use model-router-setup to configure my router.” In Pi you can also invoke `/skill:model-router-setup`.

## Pi (prototype)

[`packages/pi-router`](packages/pi-router) brings the same routing core to
[Pi](https://pi.dev) as the model `router/auto`, with the local judge, a
`/router` command set (pool editing with completion, pricing, quality,
timing), and the local dashboard. Install the published package:

```sh
pi install npm:@231self/pi-model-router@0.1.0
```

Create `~/.pi/agent/pi-router.json` listing the models to route between, then
start Pi with the extension:

```sh
pi --model router/auto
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
