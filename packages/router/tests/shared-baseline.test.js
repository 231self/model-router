import { expect, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { saveConfig } from '@231self/opencode-shared/config.js'
import { writePin } from '@231self/opencode-shared/state.js'
import { loadCore } from '@231self/routing-core/wasm.js'
import { Router } from '../src/router.js'
import { buildCoreRequest, extractTurnSignals } from '../../pi-router/src/adapter.js'
import { normalisePiConfig } from '../../pi-router/src/config.js'
import { resolvePool } from '../../pi-router/src/pool.js'

// Synthetic fixed rate cards in dollars per million tokens. Only the second
// model can complete the image task. No endpoint, API key or real transcript.
const cards = [
  { id: 'small', input: ['text'], price: 1 },
  { id: 'vision', input: ['text', 'image'], price: 8 },
]
const fixtures = [
  { task: 'text', text: 'What is two plus two?', replies: { small: 4, vision: 4 }, answer: 4, image: false, statuses: [], chosen: 'small' },
  { task: 'image after recovered tool', text: 'Count the squares.', replies: { small: null, vision: 3 }, answer: 3, image: true, statuses: ['error', 'success'], chosen: 'vision' },
  { task: 'unresolved tool failures', text: 'Count the squares.', replies: { small: null, vision: 3 }, answer: 3, image: true, statuses: ['error', 'error'], chosen: 'vision' },
]

async function replay(fixture) {
  const core = await loadCore()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-baseline-'))
  const env = { OMLX_ROUTER_CONFIG: path.join(dir, 'config.json'), OMLX_ROUTER_STATE: dir }
  const nowMs = 1700000000000
  const clock = spyOn(Date, 'now').mockReturnValue(nowMs)
  try {
    const settings = { pool: { source: 'available' }, quality: { source: 'manual' }, pricing: { source: 'catalog' }, judge: { enabled: false } }
    saveConfig(settings, { env })
    const piSettings = normalisePiConfig(settings)
    const models = cards.map(({ id, input, price }) => ({ providerID: 'mock', id, name: id, type: 'chat', status: 'active',
      cost: [{ input: price, output: price * 2, cache: { read: price / 4, write: price } }],
      limit: { context: 64000, output: 8192 }, capabilities: { tools: true, input, output: ['text'] } }))
    const available = cards.map(({ id, input, price }) => ({ provider: 'mock', id, name: id, input, tools: true,
      contextWindow: 64000, maxTokens: 8192, cost: { input: price, output: price * 2, cacheRead: price / 4, cacheWrite: price } }))
    const sessionID = 'replay'
    const text = fixture.text
    const signals = extractTurnSignals([{ role: 'user', content: [{ type: 'text', text }, ...(fixture.image ? [{ type: 'image' }] : [])] }])
    // OpenCode reads the previous context estimate from its pin; Pi estimates
    // from its transcript. Supply equivalent context without forcing a model.
    writePin('opencode', sessionID, { lastContextTokens: signals.lastContextTokens }, env)
    const calls = []
    const router = new Router({ env, ctx: {
      session: { get: async () => ({ id: sessionID }), switchModel: async () => {} },
      model: { list: async () => models }, provider: { list: async () => [] },
    }, core: { route(req) { const result = core.route(req); calls.push({ req, result }); return result } } })
    for (const status of fixture.statuses) router.toolAfter({ sessionID, tool: 'check', status })
    await router.prompt({ sessionID, prompt: { text, files: fixture.image ? [{ mime: 'image/png' }] : [] } })
    expect(calls).toHaveLength(1)
    const { req, result } = calls[0]
    const { pool } = resolvePool({ config: piSettings, env, available, prices: null, qualityScores: null, turns: [] })
    const pi = buildCoreRequest({ sessionId: sessionID, signals, pool, config: { settings: piSettings }, nowMs })
    const piResult = core.route(pi)
    expect(req.pool.map(m => [m.modelID, m.cost])).toEqual(pi.pool.map(m => [m.modelID, m.cost]))
    expect(req.nowMs).toBe(pi.nowMs)
    // Pi's current adapter does not report tool failures to the policy. Freeze
    // that difference rather than claiming equivalent evidence for this case.
    expect(req.turn).toEqual({ ...pi.turn, toolFailures: fixture.statuses.at(-1) === 'error' ? 2 : 0 })
    expect(pi.turn.toolFailures).toBe(0)
    for (const response of [result, piResult]) {
      expect(response.action).toBe('decide')
      expect(response.decision.id).toBe(fixture.chosen)
      // Deterministic verifier over synthetic provider outcomes. This checks
      // the workload and route together; it is not a live model-quality claim.
      expect(fixture.replies[response.decision.id]).toBe(fixture.answer)
    }
    if (req.turn.toolFailures === pi.turn.toolFailures) expect(result.decision).toEqual(piResult.decision)
    return [result.decision, piResult.decision]
  } finally {
    clock.mockRestore()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

for (const fixture of fixtures) test(`fixed-clock baseline: ${fixture.task}`, async () => {
  expect(await replay(fixture)).toEqual(await replay(fixture))
})
