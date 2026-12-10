import { expect, test } from 'bun:test'
import { usedInWindow, attachQuotaEvidence } from '../src/quota-evidence.js'
import { loadCore } from '../src/wasm.js'

const now = 50000
const local = { scope: 'account', unit: 'tokens', durationMs: 1000 }
const coverage = { exclusive: true, scope: 'account', unit: 'tokens', from: 49000, to: now }
const charge = { scope: 'account', unit: 'tokens', request: 'physical-request', at: 49001, verified: true, amount: 51 }
test('local windows require attributable, exclusive, complete coverage; cross-host duplicates count once', () => {
  const input = { now, coverage, charges: [charge, { ...charge }, { ...charge, request: 'old', at: 40000 }, { ...charge, scope: 'other' }] }
  expect(usedInWindow(local, input)).toBe(51)
  expect(usedInWindow({ ...local, durationMs: null, startMs: 49000 }, input)).toBe(51)
  for (const change of [{ exclusive: false }, { from: 49002 }, { to: now-1 }, { scope: 'different' }, {unit:'USD'}]) {
    expect(usedInWindow(local, { ...input, coverage: { ...coverage, ...change } })).toBeNull()
  }
  expect(usedInWindow(local, { ...input, charges: [charge, { ...charge, amount: 52 }] })).toBeNull()
})

function request(mode) {
  const model = id => ({ providerID: 'mock', modelID: id, name: id, capabilities: { tools: true, input: ['text'] }, qualityOverride: 1,
    cost: [{ input: 1, output: 2 }], limit: { context: 100000, output: 8192 } })
  const quota = { modelScopes: { 'mock/a': 'private-account', 'mock/c': 'private-account' }, windows: [
    { scope: 'private-account', source: 'provider', unit: 'requests', observedAt: now, maxAgeMs: 100, startMs: 1000, resetMs: now+1000, capacity: 100, used: 95 },
    { scope: 'private-account', source: 'provider', unit: 'requests', observedAt: now, maxAgeMs: 100, durationMs: 50000, capacity: 100, remaining: 0 },
  ] }
  return { abi: 1, kind: 'primary', nowMs: now, pool: ['a','b','c'].map(model), turn: { promptText: 'hi' },
    settings: { judge: { enabled: false }, economics: { quotaPressure: mode, quota } } }
}

test('shared pressure selects another adequate candidate only in active mode', async () => {
  const core = await loadCore()
  for (const host of ['opencode','pi','kilo']) {
    for (const mode of ['off','observe','active']) {
      const req = attachQuotaEvidence({ ...request(mode), host })
      expect(JSON.stringify(req)).not.toContain('private-account')
      const result = core.route(req)
      expect(result.decision.id).toBe(mode === 'active' ? 'b' : 'a')
      if (mode === 'off') expect(result.log.quotaPressure).toBeUndefined()
      else {
        const report = result.log.quotaPressure
        expect(report.proposed).toBe('mock/b')
        expect(report.windows['mock/a']).toEqual(report.windows['mock/c'])
        expect(report.windows['mock/a']).toMatchObject({ window: 1, penalty: 0.15 })
      }
    }
  }
})
test('expired windows are neutral; pressure cannot exclude the only eligible model', async () => {
  const core = await loadCore()
  const req = request('active')
  req.pool = req.pool.slice(0,1)
  expect(core.route(attachQuotaEvidence(req)).decision.id).toBe('a')
  req.nowMs += 101
  expect(core.route(attachQuotaEvidence(req)).log.quotaPressure).toBeUndefined()
})
