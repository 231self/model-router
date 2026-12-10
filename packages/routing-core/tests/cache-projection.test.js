import { expect, test } from 'bun:test'
import { loadCore } from '../src/wasm.js'

function comparison() {
  const model = (id, read) => ({ providerID: 'mock', modelID: id, cost: [{ input: 1, cache: { read } }], limit: { context: 200000 } })
  const basis = id => ({ model: { providerID: 'mock', id }, ttlMs: 1000, readPriceKnown: true, primesOnWrite: true, refreshOnHit: true })
  return { abi: 1, kind: 'cache.compare', pool: [model('current', 0.48), model('next', 0.24)],
    settings: { pin: { maxTurns: 4, cacheHitRatio: 1 } }, projection: {
      stay: { ...basis('current'), readShare: 1, remainingMs: 1000 }, switch: basis('next'),
      input: 100000, output: 0, suffix: 0, intervalMs: 100,
    } }
}

test('read-only comparison first recovers a cold switch on turn four', async () => {
  const core = await loadCore()
  expect(core.route({ abi: 1, kind: 'capabilities' }).cacheCompare).toBe(1)
  const req = comparison()
  const answer = core.route(req)
  expect(answer.action).toBe('estimate')
  expect(answer.pin).toBeUndefined()
  expect(answer.estimate.stayTurns).toEqual([0.048,0.048,0.048,0.048])
  expect(answer.estimate.switchTurns).toEqual([0.100,0.024,0.024,0.024])
  expect(answer.estimate.breakEvenTurn).toBe(4)
  expect(answer.estimate.clearsMargin).toBe(true)
  req.projection.margin = 0.2
  expect(core.route(req).estimate.clearsMargin).toBe(false)
  req.projection.switch.ttlMs = 100
  expect(core.route(req).estimate.switchTurns).toEqual([0.1,0.1,0.1,0.1])
  req.projection.intervalMs = 0
  expect(core.route(req).estimate.switchTurns).toEqual([0.1,0.1,0.1,0.1])
})

test('charge tiers on crossing, a single rebuild on overflow, and suffix as fresh', async () => {
  const core = await loadCore()
  const req = comparison()
  req.settings.limits = { contextFitRatio: 1 }
  req.pool[1].limit.context = 115000
  req.pool[1].cost.push({ tier: { size: 105000 }, input: 2, cache: { read: 0.5, write: 1.5 } })
  req.projection.suffix = 10000
  req.projection.switch.writeRule = 'surcharge'
  const {switchTurns} = core.route(req).estimate
  expect(switchTurns[0]).toBeCloseTo(0.1, 10) // no write surcharge in first tier
  expect(switchTurns[1]).toBeCloseTo(0.07, 10) // 100k cached at 0.5, 10k fresh at 2
  expect(switchTurns[2]).toBeCloseTo(0.02875, 10) // rebuilt at 1/4 budget, charged once
  expect(switchTurns[3]).toBeCloseTo((28750 * 0.24 + 10000)/1e6, 10)
  req.settings.pin.cacheHitRatio = 0
  expect(core.route(req).estimate.stayTurns[0]).toBeCloseTo(0.1, 10)
})

test('only an active price gate can veto an otherwise cheaper adequate model', async () => {
  const core = await loadCore()
  const req = comparison(); req.kind='primary'; delete req.projection
  for (const m of req.pool) Object.assign(m,{ qualityOverride:1, capabilities:{tools:true,input:['text']} })
  req.pool[1].cost=[{input:0.1, output:0.1, cache:{read:0.01,write:10}}]
  Object.assign(req,{ nowMs:1000, turn:{promptText:'continue',lastContextTokens:90000}, pin:{model:{providerID:'mock',id:'current'}, since:900,lastTurnAt:900} })
  req.settings.judge={enabled:false}; req.settings.pin={mode:'balanced',maxTurns:2,costSwitchRatio:1.05,cacheHitRatio:0.8}
  req.settings.economics={cacheProjection:'observe', intervalMs:100, cacheModels:{'mock/next':{primesOnWrite:true,writeRule:'total',ttlMs:1000,readPriceKnown:true}}}
  const shadow=core.route(req)
  expect(shadow.decision.id).toBe('next'); expect(shadow.log.cacheProjection.proposed).toBe('mock/current')
  req.settings.economics.cacheProjection='active'
  const active=core.route(req); expect(active.decision.id).toBe('current'); expect(active.decision.reason).toBe('switch-not-recovered')
  req.kind='compact-probe'; expect(core.route(req).log.cacheProjection).toBeUndefined()
  req.kind='primary'; req.settings.pin.mode='switch'; expect(core.route(req).decision.id).toBe('next')
  req.settings.pin.mode='balanced'; req.pool.shift(); expect(core.route(req).decision.id).toBe('next')
})

test('cap bounds inspection; absent candidate or price is not a zero-dollar estimate', async () => {
  const core = await loadCore()
  const req = comparison()
  req.settings.pin.maxTurns = 1000000
  expect(core.route(req).estimate.horizon).toBe(128)
  req.pool[1].cost = []
  expect(core.route(req).reason).toBe('missing_projection_basis')
  req.pool = []
  expect(core.route(req).action).toBe('skip')
})
