# Improve shared model routing

## Why

OpenCode and Pi share a routing core, so the same estimate can overprice a cold switch in either host. Both need a common way to weigh real cache usage, remaining plan quota, and the next safe step when the current model struggles.

## What Changes

- In the shared selector, compare staying warm with a cold switch that can warm up over later turns. Account for provider cache read/write rates, long-context price tiers, and rebuild costs. Use request-level observations where attributable and label fallbacks.
- Add a break-even check for price-driven switches, shared quota-aware scoring for known subscription windows, and bounded estimate calibration from comparable actual charges. Show the result through each host's existing inspection surfaces.
- Use a shared repeated-tool-failure policy. Improve OpenCode's existing escalation path and wire verified Pi failures to the same decision. Apply the result at each host's supported boundary without replaying executed tools.
- Add a shared stay/switch/delegate decision and a bounded planning call in both OpenCode and Pi. Each adapter uses its host's generation, cancellation, and context APIs to preserve the primary model and its reusable prefix where possible.
- Apply the shared economics in Kilo through its existing boundary adapter when evidence supports it. Report unavailable hooks explicitly and keep request-level actions gated by verified support.
- Verify equivalent decisions across hosts, exercise OpenCode and Pi dispatch with real hosts and mock providers, and compare the resulting Pi behavior against a pinned pi-smart-router revision.

## Capabilities

### New Capabilities

- `routing-cache-economics`: request-level cache evidence, cost trajectories, break-even, and bounded calibration shared by the router hosts.
- `routing-quota-pressure`: scoped allowance evidence, shared quota-aware scoring, and host-specific recovery.
- `routing-loop-recovery`: shared repeated-failure policy and verified host escalation boundaries.
- `routing-planning-delegation`: shared planning decision and bounded host execution of delegated calls.

### Modified Capabilities

None. The current implementation, the repository design of record, and the completed Pi feature-port change are the behavioral baselines. The repository has no archived OpenSpec capability baselines.

## Impact

The routing core gains shared evidence and decision rules. The OpenCode V2 and Pi adapters both supply evidence and apply decisions in this change. The Kilo adapter consumes the shared scorer with its supported next-turn behavior. Shared config, billing, usage attribution, and dashboard code carry the same meanings across hosts. See the [design](design.md) for hook boundaries, release gates, and independent rollback.

The comparison is grounded in [pi-smart-router's cache break-even, delegation, and quota behavior](https://github.com/beettlle/pi-smart-router/blob/2c87b7827a446dcad019fb488a4104a9533e7c8b/README.md).
