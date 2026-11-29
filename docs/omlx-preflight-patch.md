# oMLX prefill-preflight patch (local, pending upstream)

Status: proposed upstream as https://github.com/jundot/omlx/pull/5773
(the endpoint is in the PR branch `prefill-preflight-endpoint`). The local
app-patch route was dropped: macOS protects app bundles even from root,
and the upstream PR is the right home. Until the PR lands (and users
upgrade), the router's learned-ceiling heuristic covers unpatched oMLX.

## Why

The oMLX prefill memory guard rejects an oversized prompt **after** the
request is dispatched. The failure surfaces in OpenCode as a host retry
notice ("oMLX prefill memory guard rejected this prompt"), which the
plugin cannot un-render. The guard's admission math exists inside oMLX
(`Scheduler.preflight_or_raise`) but is not exposed over HTTP, so a
router cannot ask "would this prompt fit right now?" before dispatching.

## What the patch adds

One endpoint in `omlx/server.py`, `POST /v1/prefill/preflight`:

```json
{ "model": "<model-id>", "num_prompt_tokens": 45000, "cached_tokens": 0 }
```

```json
{ "fits": true,  "checked": true }
{ "fits": false, "checked": true,  "reason": "prefill_memory_exceeded",
  "estimated_bytes": 31234…, "limit_bytes": 26323…, "message": "…" }
{ "fits": true,  "checked": false, "reason": "model-not-loaded" }
{ "fits": true,  "checked": false, "reason": "guard-unavailable" }
```

Design points (these are the upstream argument):

- **Reuses the guard's own math** — calls `Scheduler.preflight_or_raise`,
  the exact admission check the dispatch path runs. No duplicated formula.
- **Read-only and non-loading** — only models already resident are
  checked; asking never loads a model or changes state. `checked: false`
  means "unknown", and the router falls back to its heuristic.
- **The answer is data** — HTTP 200 in both fits and no-fit cases; the
  dry run never raises the guard's 400.
- **No prompt content crosses the wire** — only token counts and the
  model id.

Known approximation: the endpoint runs the first-attempt admission check
only (no eviction credit retry), so it can answer "does not fit" where
the real dispatch would fit after evicting cache. Conservative by
design: the router routes to another model instead.

## Files

- `patches/omlx-preflight-endpoint.patch` — unified diff against oMLX
  0.6.4 `omlx/server.py`.
- `patches/UPSTREAM-DRAFT.md` — the proposal text posted as PR #5773.

macOS note (why the local patch was dropped): app bundles are protected
(TCC "App Management"); writes are denied "Operation not permitted" even
for root and for the user's own terminal without that grant.

## Router use

The router probes the endpoint before dispatch when a provider's base
URL is loopback, and routes away from a model that answers
`fits: false`. On `checked: false` or a missing endpoint (404 — unpatched
oMLX or another provider), it falls back to the learned-ceiling
heuristic. So behavior degrades gracefully everywhere, and gets exact
wherever oMLX is patched (or, later, upstream).

## Upstream plan

Propose the endpoint to `jundot/omlx` (the error body already carries
`estimated_bytes`/`limit_bytes` for the same reason: clients should not
regex-match human messages). Ideal upstream shape adds a
`preflight_tokens()` engine method alongside `preflight_chat()` so every
engine type answers, and the endpoint sits next to
`/v1/messages/count_tokens`.
