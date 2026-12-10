// One verified account snapshot for an isolated loopback scenario. Near-equal
// models: ordinary quality picks A; a nearly depleted request window favors B.
export function quotaFixture(mode, model, now = Date.now()) {
  return {
    policyWeights: { cost: 0, quality: 1, latency: 0 },
    economics: { quotaPressure: mode, quota: { modelScopes: { [model]: 'fixture-scope' }, windows: [
      { scope: 'fixture-scope', source: 'provider', unit: 'requests', capacity: 100, used: 99,
        startMs: now-1000, resetMs: now+600000, observedAt: now, maxAgeMs: 600000 },
    ] } },
  }
}
