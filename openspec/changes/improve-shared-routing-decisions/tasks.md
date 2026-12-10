# Implementation checklist

## 1. Establish the shared baseline and host contracts

- [x] 1.1 Freeze the existing shared core and both host baselines with fixed-clock replay fixtures, rate cards, task outcomes, and tool failure traces. Verify a second run yields the same model decisions and that equivalent input from OpenCode and Pi reaches the same core policy.
- [ ] 1.2 Extend the real OpenCode V2 and Pi loopback harnesses to observe tool IDs, request kinds, serialized context, usage, and cancellation. Verify the existing baseline matrix, the oldest verified host versions, and Kilo's next-turn behavior.
- [ ] 1.3 Probe both hosts' public request boundaries, same- and cross-provider continuation, model-specific tool-free generation, and append-only request context. Record what each path supports and test the fallback for paths that fail the probe. OpenCode prompts queued twice or steered mid-turn must never trigger an early side call.
- [ ] 1.4 Define the additive shared request/evidence and decision response, capability checks, and independent config modes. Test old WASM, old adapter, legacy Pi config, last-good reload, and existing OpenCode defaults. Document the wire additions in `docs/protocol.md`.

## 2. Implement shared cache pricing and switching

- [x] 2.1 Add a shared normalizer for per-request input/read/write counters and evidence provenance. Test disjoint versus inclusive usage, missing fields, host-filled zero, true zero, write-total versus surcharge pricing, and old records.
- [ ] 2.2 Wire OpenCode's physical step and execution events into the cache input. Verify prompt-to-step correlation, physical model changes, mixed retry or failover steps, native and plugin compaction, isolated parent/child sessions, and title/generate/summary exclusion.
- [ ] 2.3 Wire Pi's completion tracker and branch events into the same evidence input. Verify out-of-order results, sectioned history, forks, cancellation, and missing or ambiguous observations. Ensure Kilo emits only the evidence its shim can establish.
- [ ] 2.4 Implement shared scope and lifetime rules. Test write-based expiry versus hit-refreshed expiry, explicit zero discount, prefix and account mismatches, scope reset after compaction, restart with and without a proven match, and legacy fallbacks. Verify diagnostics contain only bounded safe fields.
- [x] 2.5 Implement the bounded per-candidate cost projection in Rust. Verify the turn-four crossover, ordinary input fallback, cold-to-warm pricing, replanning after expiry, marginal long-context tier crossing, and one rebuild at overflow. Verify OpenCode's compact-on-downgrade probe cannot act or reuse the original prefix evidence.
- [ ] 2.6 Use the break-even margin for price-driven automatic changes while preserving hard gates, manual selection, and soft-pin protections. Test active and observe in real OpenCode and real Pi with the same prices. Assert proposed versus applied decisions and expose the explanation in their commands and dashboard. Document config and examples in both READMEs.

## 3. Implement shared quota pressure and calibration

- [ ] 3.1 Build the shared quota observation model over existing plan resolution. Verify fixed and rolling windows, simultaneous constraints, freshness, exclusive and partial history, and opaque billing scope. Wire both adapters' known local observations plus a documented provider observation path where available. Test cross-host deduplication and unresolved account mapping.
- [x] 3.2 Apply a bounded quota score term in the shared core. Verify two equally adequate candidates under different pressure, many models on one account, overlapping windows, zero pressure for pay-as-you-go/local models without a cap, and safe behavior when only one candidate fits. Verify both hosts explain the binding window and Kilo can consume the common numeric input.
- [ ] 3.3 Extend OpenCode's retry and model-resolution handling with request-scoped state for structured exhaustion. Test same-provider redirect, cross-provider session switch, exhausted-only pools, changed manual selection, ambiguous 429, output or tools already started, and concurrent sessions. Verify the retry uses the pending request's route rather than another session's latest decision.
- [ ] 3.4 Extend Pi's host-offered retry with the shared confirmed-exhaustion decision and configured backup. Test the one-backup budget across quota and prefill errors, skipped retry after output or tools, and unsupported host retry. Verify both adapters respect scope and existing behavior when off.
- [ ] 3.5 Match predictions to verified charges at the OpenCode step or Pi completion. Test stale and duplicate events, mixed billing units, host-computed dollar estimates, and model/scope drift. Verify the shared bounded calibrator stays neutral with insufficient evidence and improves held-out fixtures before active rollout. Document charge provenance and quota behavior in both READMEs and `docs/data-sources.md`.

## 4. Apply shared loop recovery to both adapters

- [ ] 4.1 Qualify tool executions in OpenCode and Pi and feed the same repeated-failure signal to the core. Test call-ID deduplication, successful recovery, different arguments, declined approvals, aborts, concurrent tools, and parent/child and branch isolation. Verify tool arguments, results, and action fingerprints stay out of persistent state.
- [x] 4.2 Reuse the shared escalation path with a pinned incumbent. Test that capability improves within the eligible pool, manual control wins, a second escalation in the same run is suppressed, and existing OpenCode behavior remains the baseline when off or observing.
- [ ] 4.3 Implement next-user escalation in both adapters and same-run recovery only on the boundaries qualified in phase 1. Verify with real OpenCode and Pi that the previous tool result remains visible, each tool executes exactly once, unsupported paths defer safely, and late or superseded events cannot select a new model. Document the boundaries and explain skipped actions in each host.

## 5. Execute shared planning delegation in OpenCode and Pi

- [ ] 5.1 Add the pure stay/switch/delegate decision to the routing core, with a typed recommendation and an ordinary-route fallback. Verify warm eligible primary, a primary that needs more capability, target policy exclusions, quota pressure, delegate cost and context growth, and observe mode.
- [ ] 5.2 Implement the OpenCode adapter through qualifying transient generation and a matched outgoing context hook. Verify no extra call at prompt admission, one call per admitted primary dispatch, safe cancellation, no tools, bounded provider input, and no recursion on title/compaction/generate/continuation/retry. Test same- and cross-provider delegate choices without changing the selected primary model.
- [ ] 5.3 Implement the Pi adapter through the public model registry and qualified append point. Verify one call and one ephemeral note, original primary model selection, timeout/cancellation, unsupported versions, duplicate/late results, and no inherited tools or history.
- [ ] 5.4 Add the explicit one-turn brief control in both hosts, plus effective model, limits, and unavailable-reason inspection. Test scope, expiry, clearing, credentials and structured data exclusion, and no transcript or log retention of the brief and advisory text. Document how the user opts in for the chosen model/provider.
- [ ] 5.5 Verify byte-equivalent preexisting serialized prefixes, existing tool schemas, and no added native history entries in both real-host mock suites. Test added-tail budget and subsequent cache evidence, provider inability to support a safe append, ordinary-route fallback, and cancellation before the primary starts.
- [ ] 5.6 Attribute primary and delegate usage and charges as separate requests while preserving main turn counts. Test billed failed side calls, unavailable usage, scoped quotas, repeat observation/settlement, and no delegate warming credit for the primary. Verify local dashboard totals and documentation in both packages.

## 6. Verify parity and release readiness

- [ ] 6.1 Run `bun run check`, `bun run test:e2e:pi`, `bun run test:e2e:failover`, and `bun packages/router/tests/e2e/run.mjs --host opencode`. Run the Kilo next-turn scenario in its host harness. Verify current defaults, additive ABI/dependencies, size/security gates, and unchanged baseline test fixtures where features are disabled.
- [ ] 6.2 Run same-evidence core parity and active end-to-end cases for all four capabilities in both Pi and OpenCode. Verify per-feature rollback, stale evidence handling, missing hook diagnostics, route timing, and isolation across providers and simultaneous sessions.
- [ ] 6.3 Publish a reproducible baseline/candidate evaluation with task success, raw and projected charges, cache behavior, switches, delegated usage, and latency. Run the pinned pi-smart-router comparison when the workloads and providers can be matched, and report limitations.
- [ ] 6.4 Update the design of record, affected changelogs, and staged release dependency order. Check both hosts' help and documented commands. Record the evidence needed to promote a shared default and the independently reversible settings for each capability.
