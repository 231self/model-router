# @231self/routing-core

The host-neutral engine behind [`@231self/opencode-router`](../router)
(OpenCode V2 / Kilo) and [`@231self/pi-model-router`](../pi-router) (Pi).
It holds what both adapters share and nothing host-specific: no host
hooks, no TUI, no CLI.

| Export | Contents |
|---|---|
| `@231self/routing-core/wasm.js` | Loads `dist/core.wasm` — the Rust decision engine, one binary for both hosts |
| `@231self/routing-core/judge.js` | The local oMLX/llama.cpp judge client and its verdict calibration |
| `@231self/routing-core/pricing.js` | Fetch side of the public price table (models.dev, LiteLLM) |
| `@231self/routing-core/quality.js` | The measured quality-score table (Epoch, LMArena) |
| `@231self/routing-core/pool.js` | Pool resolution: sources, globs, filters, pricing precedence |
| `@231self/routing-core/web.js` | The local dashboard server (`127.0.0.1` only) and its JSON API |
| `@231self/routing-core/web-data.js` | The dashboard's allow-list JSON builders |
| `@231self/routing-core/format.js` | Duration, path, and timing-section formatters |
| `@231self/routing-core/version.js` | The core ABI version |

This package is a library: it is installed as a dependency of the two
adapter plugins, not loaded directly. It depends only on
`@231self/opencode-shared`.

## Build

The Rust crate lives in [`packages/router/core`](../router/core) (it
predates this package); `bun run build:wasm` compiles it to
`dist/core.wasm` here. The binary is committed, so a checkout needs no
Rust toolchain.

## Tests

```sh
bun test packages/routing-core   # judge, wasm, pricing, quality, pool, dashboard
```
