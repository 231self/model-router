# Upstream draft — prefill-preflight endpoint for jundot/omlx

Posted as https://github.com/jundot/omlx/pull/5773 (branch
`prefill-preflight-endpoint` on the `amit231self/omlx` fork). Kept here
as the design record.

---

Title: Feature request: expose the prefill memory guard as a dry-run
preflight endpoint (`POST /v1/prefill/preflight`)

Body:

## Problem

The prefill memory guard rejects an oversized prompt at dispatch time
(HTTP 400 `prefill_memory_exceeded`). This is the right behavior, but
for anything sitting in front of oMLX (routers, agents, coding tools)
the rejection is how the limit is *discovered* — the request has already
been sent, and the user sees the failure even when the caller recovers
silently by retrying elsewhere.

oMLX already knows the answer before dispatch:
`Scheduler.preflight_or_raise` computes the admission estimate from
token counts and current usage. It is just not reachable from outside.

## Proposal

Add a dry-run endpoint next to `/v1/messages/count_tokens`:

```
POST /v1/prefill/preflight
{ "model": "<id>", "num_prompt_tokens": 45000, "cached_tokens": 0 }

200 { "fits": true,  "checked": true }
200 { "fits": false, "checked": true,  "reason": "prefill_memory_exceeded",
      "estimated_bytes": …, "limit_bytes": …, "message": "…" }
200 { "fits": true,  "checked": false, "reason": "model-not-loaded" }
```

Semantics:

- Reuses the existing admission math (`preflight_or_raise`), no formula
  duplication. A follow-up could add a `preflight_tokens()` engine method
  beside `preflight_chat()` so DFlash/distributed engines answer too.
- Read-only and non-loading: only resident models are checked; asking
  must not load a model (that would perturb the memory picture being
  asked about). `checked: false` = unknown.
- The answer is data: 200 in both directions, no guard exception.
- Request carries only token counts and the model id — no prompt content.

Continuing the pattern from #1754 and the `estimated_bytes` /
`limit_bytes` error fields: let clients branch on numbers instead of
reconstructing state from human messages.

## Consumer

The OpenCode oMLX router probes the endpoint before dispatch and routes
oversized turns to another model up front — the guard stops being
discovered through visible failures. Where the endpoint is absent (older
oMLX), the router falls back to a learned-size heuristic, so the endpoint
is an optimization, not a requirement.

We carry a working local patch against 0.6.4 (attached to the issue) and
can turn it into a PR against `main`.
