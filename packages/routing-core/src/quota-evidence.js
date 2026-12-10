// Normalize explicitly mapped finite allowances. Provider/account names are
// not interchangeable: without a configured opaque scope there is no match.
const units = new Set(['requests', 'tokens', 'credits', 'USD'])
const num = value => Number.isFinite(value) && value >= 0
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 128
const time = value => Number.isSafeInteger(value) && value >= 0

/** A rolling local window needs complete coverage of its entire duration,
 * and a fixed one needs coverage from its start. Never use a partial sum if
 * two sources disagree about a request. No caller-provided ID is returned.
 */
export function usedInWindow(window, { now, coverage, charges = [] }) {
  const start = window.durationMs ? now - window.durationMs : window.startMs
  if (!id(window.scope) || !units.has(window.unit) || !time(start) || coverage?.exclusive !== true ||
      coverage.scope !== window.scope || coverage.unit !== window.unit || !time(coverage.from) || coverage.from > start ||
      !time(coverage.to) || coverage.to < now || !Array.isArray(charges) || charges.length > 4096) return null
  const seen = new Map()
  for (const charge of charges) {
    if (charge?.scope !== window.scope || charge.unit !== window.unit) continue
    if (!time(charge.at)) return null
    if (charge.at < start || charge.at > now) continue
    if (!id(charge.request) || !num(charge.amount) || charge.verified !== true) return null
    if (seen.has(charge.request) && seen.get(charge.request) !== charge.amount) return null
    seen.set(charge.request, charge.amount)
  }
  const sum = [...seen.values()].reduce((a,b) => a+b, 0)
  return num(sum) ? sum : null
}

/** A caller can supply verified local observations via window.local; a
 * configured provider snapshot uses observedAt + maxAgeMs. Never infer that
 * the turn log covers an account. Limit stale snapshots even if misconfigured.
 */
export function quotaEvidence(config, pool, now) {
  const economics = config?.economics
  if (!['observe','active'].includes(economics?.quotaPressure) || !time(now)) return undefined
  const { windows, modelScopes } = economics.quota ?? {}
  if (!Array.isArray(windows) || windows.length > 32 || !modelScopes || typeof modelScopes !== 'object') return undefined
  const evidence = {}
  for (const model of pool) {
    const label = `${model.providerID}/${model.modelID}`
    const scope = modelScopes[label]
    if (!id(scope)) continue
    const eligible = []
    for (const [index,w] of windows.entries()) {
      if (w?.scope !== scope || !units.has(w.unit) || !num(w.capacity) || !w.capacity) continue
      const rolling = time(w.durationMs) && w.durationMs > 0
      const fixed = time(w.startMs) && time(w.resetMs) && w.startMs <= now && now < w.resetMs
      if (rolling === fixed || (rolling && (w.resetMs != null || w.startMs != null))) continue
      let used
      if (w.source === 'provider') {
        if (!time(w.observedAt) || w.observedAt > now || !time(w.maxAgeMs) || !w.maxAgeMs ||
          now - w.observedAt >= Math.min(w.maxAgeMs, rolling ? w.durationMs : w.resetMs-w.startMs, 86400000) ||
          (fixed && w.observedAt < w.startMs)) continue
        used = w.used ?? (num(w.remaining) && w.remaining <= w.capacity ? w.capacity-w.remaining : null)
        if (w.used != null && w.remaining != null && (!num(w.remaining) || w.used + w.remaining !== w.capacity)) continue
      } else if (w.source === 'local') {
        used = usedInWindow(w, { ...w.local, now })
      } else continue
      // One request is the minimum known dispatch. Other units require an
      // explicit draw in this window's units; never guess credits from USD.
      const draw = w.drawByModel?.[label] ?? (w.unit === 'requests' ? 1 : null)
      if (!num(used) || !num(draw)) continue
      // With no cadence estimate we know only the pending request. A fixed
      // window cannot charge projected turns at or beyond its reset. Rolling
      // windows have no single future reset: project only this dispatch.
      const interval = economics.quota.intervalMs
      const horizon = Math.max(1, Math.min(128, Math.floor(config.pin?.maxTurns ?? 8)))
      const count = fixed && time(interval) && interval > 0 ? Math.min(horizon,Math.ceil((w.resetMs-now)/interval)) : 1
      if (!num(count*draw)) continue
      eligible.push({ index, capacity: w.capacity, used, draw: count*draw, unit: w.unit, source: w.source,
        observedAt: w.source === 'provider' ? w.observedAt : now, ...(fixed ? {resetMs:w.resetMs} : {durationMs:w.durationMs}) })
    }
    if (eligible.length) evidence[label] = eligible
  }
  return evidence
}

// Format the numeric binding index, not an account ID or a provider reply.
export function quotaLines(report) {
  if (!['observe', 'active'].includes(report?.mode) || !report.windows) return []
  return Object.entries(report.windows).slice(0, 8).flatMap(([model, w]) =>
    id(model) && Number.isInteger(w?.window) && w.window >= 0 && w.window < 32 && units.has(w.unit) && num(w.penalty)
      ? [`${model}: quota window ${w.window + 1} (${w.unit}), score −${w.penalty.toFixed(3)} · ${report.mode}`] : [])
}

// Retain no raw account mappings, request IDs or charge history on the wire.
export function attachQuotaEvidence(req) {
  if (!req.settings?.economics?.quota) return req
  const { quota, ...economics } = req.settings.economics
  return { ...req, quotaEvidence: quotaEvidence(req.settings, req.pool, req.nowMs), settings: { ...req.settings, economics } }
}
