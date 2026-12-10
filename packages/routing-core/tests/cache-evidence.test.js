import { expect, test } from 'bun:test'
import { CacheEvidence, normalizeCacheUsage as normalize, normalizeWriteRate } from '../src/cache-evidence.js'

const counters = { kind: 'physical-request', semantics: 'disjoint', provenance: 'reported', input: 20000, read: 75000, write: 5000 }
const obs = normalize(counters)
test('inclusive and disjoint accounting describe the same physical input', () => {
  expect(obs).toEqual({ fresh: 20000, read: 75000, write: 5000, total: 100000, source: 'measured', readShare: 0.75 })
  expect(normalize({ ...counters, input: 100000, semantics: 'inclusive' })).toEqual(obs)
  for (const bad of [{ semantics: 'unknown' }, { semantics: 'inclusive' }, { write: undefined }, { input: null }, { input: '3' }, { input: 0.5 }, { input: Number.MAX_SAFE_INTEGER }, { kind: 'turn' }, { provenance: 'unverified' }]) {
    expect(normalize({ ...counters, ...bad }).readShare).toBeNull()
  }
  expect(normalize({ tokens: { input: 100, cache: { read: 0, write: 0 } } }).source).toBe('unknown')
})
test('host-filled zeros are not reported zeros', () => {
  expect(normalize({ ...counters, read: 0 }).readShare).toBe(0)
  expect(normalize({ ...counters, read: 0, provenance: 'host' }).reason).toBe('ambiguous-zero')
  expect(normalize({ ...counters, provenance: 'host' })).toEqual(obs)
})
test('write prices replace ordinary input exactly once', () => {
  expect(normalizeWriteRate(2, 3, 'total').rate).toBe(3)
  expect(normalizeWriteRate(2, 1, 'surcharge').rate).toBe(3)
  expect(normalizeWriteRate(2, 0, 'total').rate).toBe(0)
  for (const [write, meaning] of [[3, undefined], [undefined, 'total'], [NaN, 'surcharge']]) {
    expect(normalizeWriteRate(2, write, meaning)).toEqual({ rate: 2, source: 'ordinary-input' })
  }
})
const scope = { branch: 'b', provider: 'p', model: 'm', variant: 'default', account: 'a', prefix: 'g1' }
const query = { scope, now: 11, ttlMs: 10, clock: 'write', assumedShare: 0.8 }
test('cache identity, expiry, cold restart and explicit zero', () => {
  const store = new CacheEvidence()
  expect(store.record({ scope, at: 1, usage: obs })).toBe(true)
  store.record({ scope, at: 8, usage: normalize({ ...counters, write: 0 }) })
  expect(store.evaluate(query).reason).toBe('expired')
  expect(store.evaluate({ ...query, clock: 'hit-refresh' }).source).toBe('measured')
  expect(store.evaluate({ ...query, now: 9, assumedShare: 0 }).reason).toBe('disabled')
  expect(store.evaluate({ ...query, ttlMs: null }).reason).toBe('unknown-lifetime')
  for (const key of Object.keys(scope)) {
    expect(store.evaluate({ ...query, scope: { ...scope, [key]: 'other' } }).reason).toBe('no-match')
  }
  expect(store.record({ scope, at: 5, usage: obs })).toBe(false)
  expect(new CacheEvidence().evaluate(query).source).toBe('cold')
})
test('missing counters only get assumed credit with a documented warm anchor', () => {
  const store = new CacheEvidence()
  store.record({ scope, at: 9 })
  expect(store.evaluate(query).source).toBe('cold')
  store.record({ scope, at: 10, confirmedWrite: true })
  expect(store.evaluate(query)).toEqual({ source: 'assumed', readShare: 0.8 })
  for (let i = 0; i < 256; i++) store.record({ scope: { ...scope, branch: `other${i}` }, at: 10, usage: obs })
  expect(store.evaluate(query).reason).toBe('no-match')
})
