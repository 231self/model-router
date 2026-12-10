import { createHmac, randomBytes } from 'node:crypto'

// Process-keyed action fingerprints never cross the adapter/core boundary.
// Reject over-budget input; truncating two large arguments to the same prefix
// would turn unrelated tool calls into an apparent loop.
function actionKey(key, name, args) {
  if (typeof name !== 'string' || !name || name.length > 128) return null
  let nodes = 0, budget = 4096
  function visit(v, depth) {
    if (++nodes > 128 || depth > 8) throw new Error('limit')
    if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return v
    if (typeof v === 'string' && (budget -= v.length) >= 0) return v
    if (Array.isArray(v) && v.length <= 64) return v.map(x => visit(x,depth+1))
    if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
      const keys = Object.keys(v)
      if (keys.length > 64) throw new Error('limit')
      return Object.fromEntries(keys.sort().map(k => {
        if ((budget -= k.length) < 0) throw new Error('limit')
        return [k, visit(v[k], depth+1)]
      }))
    }
    throw new Error('unsupported')
  }
  try { return createHmac('sha256', key).update(JSON.stringify([name, visit(args, 0)])).digest('hex') }
  catch { return null }
}

/** Feed starts in source order. Finalizations may arrive out of order. Only
 * completed, actually executed failed actions count. Rejected approvals,
 * success, ambiguous batches and cancellation break a streak. */
export class ToolStreak {
  #key = randomBytes(32)
  #sessions = new Map()
  reset(scope) { this.#sessions.delete(scope) }
  start(scope, id, name, args, now) {
    if (!scope || typeof id !== 'string' || !id || id.length > 256 || !Number.isSafeInteger(now)) { this.reset(scope); return }
    let s = this.#sessions.get(scope)
    if (!s || now < s.at || now-s.at > 300000) {
      s = { at: now, count: 0, action: null, queue: [], ids: new Map(), full: false }
      this.#sessions.set(scope,s)
      if (this.#sessions.size > 128) this.#sessions.delete(this.#sessions.keys().next().value)
    }
    if (s.full || s.ids.has(id)) return
    // Once a run exceeds the deduplication budget, decline evidence until
    // the next boundary; evicting old IDs would permit duplicate counts.
    if (s.ids.size >= 128) { s.full = true; s.count = 0; s.queue = []; return }
    const item = { action: actionKey(this.#key,name,args), done: false }
    s.at = now; s.ids.set(id,item); s.queue.push(item)
  }
  finish(scope, id, { executed, failed }, now) {
    const s = this.#sessions.get(scope)
    if (!s || s.full) return
    if (!Number.isSafeInteger(now) || now < s.at || now-s.at > 300000) { this.reset(scope); return }
    const item = s.ids.get(id)
    if (!item) { this.reset(scope); return }
    if (item.done) return
    item.done = true; item.failure = executed === true && failed === true && Boolean(item.action)
    s.at = now
    while (s.queue[0]?.done) {
      const next = s.queue.shift()
      s.count = next.failure ? (next.action === s.action ? Math.min(3,s.count+1) : 1) : 0
      s.action = next.failure ? next.action : null
    }
  }
  consume(scope, now) {
    const s = this.#sessions.get(scope)
    this.reset(scope)
    return s && !s.full && !s.queue.length && Number.isSafeInteger(now) && now >= s.at && now-s.at <= 300000 ? s.count : 0
  }
}
