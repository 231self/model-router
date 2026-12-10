// Physical request accounting only. An aggregate turn (including legacy
// zero-filled turns.jsonl records) cannot establish a cache observation.
const count = value => Number.isSafeInteger(value) && value >= 0
const rate = value => Number.isFinite(value) && value >= 0
const fraction = value => rate(value) && value <= 1

/** `reported` means the source can distinguish an explicit zero from absence.
 * `host` accepts only positive counters: a schema-filled zero is ambiguous.
 * `inclusive` means input includes BOTH the read and write subsets. An
 * API with a different or undocumented convention must pass `unknown`.
 */
export function normalizeCacheUsage({ kind, semantics, provenance, input, read, write } = {}) {
  const unknown = reason => ({ source: 'unknown', reason, readShare: null })
  if (kind !== 'physical-request') return unknown('not-request')
  if (semantics !== 'disjoint' && semantics !== 'inclusive') return unknown('accounting')
  if (provenance !== 'reported' && provenance !== 'host') return unknown('provenance')
  if (![input, read, write].every(count)) return unknown('missing-counter')
  if (provenance === 'host' && [input, read, write].includes(0)) return unknown('ambiguous-zero')
  const total = semantics === 'inclusive' ? input : input + read + write
  const fresh = total - read - write
  if (!Number.isSafeInteger(total) || total <= 0 || fresh < 0) return unknown('invalid-total')
  return { source: 'measured', fresh, read, write, total, readShare: read / total }
}

/** All amounts are USD per million tokens at the SAME context tier. */
export function normalizeWriteRate(input, write, meaning) {
  if (!rate(input)) return { rate: null, source: 'unknown' }
  if (rate(write) && meaning === 'total') return { rate: write, source: 'write-total' }
  if (rate(write) && meaning === 'surcharge' && rate(input + write)) return { rate: input + write, source: 'write-surcharge' }
  return { rate: input, source: 'ordinary-input' }
}

// All components must come from matched request metadata. Never default a
// missing account or variant to a shared cache identity. This key stays in
// memory; inspection gets a bounded reason code, never the key or its parts.
function scopeKey(scope) {
  const fields = ['branch', 'provider', 'model', 'variant', 'account', 'prefix']
  const parts = fields.map(field => scope?.[field])
  return parts.every(s => typeof s === 'string' && s.length > 0 && s.length <= 256) ? JSON.stringify(parts) : null
}

export function cacheReport(raw) {
  if (!raw || !['observe','active'].includes(raw.mode) || !count(raw.horizon) || !raw.horizon || raw.horizon > 128 ||
      !rate(raw.stayTotal) || !rate(raw.switchTotal)) return null
  const label = value => typeof value === 'string' ? value.slice(0,200) : null
  return { mode:raw.mode, horizon:raw.horizon, stayTotal:raw.stayTotal, switchTotal:raw.switchTotal,
    breakEvenTurn:count(raw.breakEvenTurn) && raw.breakEvenTurn > 0 && raw.breakEvenTurn <= raw.horizon ? raw.breakEvenTurn : null,
    proposed:label(raw.proposed), applied:label(raw.applied) }
}

export function cacheLine(raw) {
  const p = cacheReport(raw)
  return p ? `Estimated USD over ${p.horizon} turns: stay ${p.stayTotal.toFixed(4)}, switch ${p.switchTotal.toFixed(4)}; break-even ${p.breakEvenTurn ?? 'not reached'} (${p.mode})` : null
}

export class CacheEvidence {
  #entries = new Map()

  /** Call only for a successful, uniquely attributed primary request. */
  record({ scope, at, usage, confirmedWrite = false, confirmedHit = false }) {
    const key = scopeKey(scope)
    if (!key || !count(at)) return false
    const prior = this.#entries.get(key)
    if (prior && prior.at >= at) return false
    const measured = usage?.source === 'measured' && fraction(usage.readShare)
    this.#entries.delete(key)
    this.#entries.set(key, {
      at, share: measured ? usage.readShare : null,
      written: confirmedWrite || (measured && usage.write > 0) ? at : prior?.written,
      hit: confirmedHit || (measured && usage.read > 0) ? at : prior?.hit,
    })
    if (this.#entries.size > 256) this.#entries.delete(this.#entries.keys().next().value)
    return true
  }

  evaluate({ scope, now, ttlMs, clock, assumedShare }) {
    const cold = reason => ({ source: 'cold', readShare: 0, reason })
    if (assumedShare === 0) return cold('disabled')
    const entry = this.#entries.get(scopeKey(scope))
    if (!entry) return cold('no-match')
    if (!count(now) || !count(ttlMs) || !ttlMs || now < entry.at) return cold('unknown-lifetime')
    const anchor = clock === 'write' ? entry.written : clock === 'hit-refresh' ? Math.max(entry.written ?? -1, entry.hit ?? -1) : null
    if (!count(anchor)) return cold('unknown-lifetime')
    if (now - anchor >= ttlMs) return cold('expired')
    if (entry.share !== null) return { source: 'measured', readShare: entry.share }
    if (fraction(assumedShare)) return { source: 'assumed', readShare: assumedShare }
    return cold('unknown-share')
  }
}
