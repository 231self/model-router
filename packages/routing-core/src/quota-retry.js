// Only structured, explicit exhaustion. A rate limit, a generic HTTP 429,
// and text mentioning credits are not proof that a billing window is empty.
export function quotaRejection(error) {
  let body = error?.response?.body
  if (typeof body === 'string' && body.length <= 8192) {
    try { body = JSON.parse(body) } catch { body = null }
  }
  const status = error?.status ?? error?.statusCode ?? error?.response?.status
  if (![402,429].includes(status)) return false
  return [error?.code, body?.error?.code].some(code => code === 'insufficient_quota' || code === 'quota_exhausted')
}
const key = value => typeof value === 'string' && value.length > 0 && value.length <= 128
const label = ref => ref?.providerID && ref?.id ? `${ref.providerID}/${ref.id}` : null
export function scopedBackup(config, failed, target, eligible) {
  const scopes=config.economics?.quota?.modelScopes
  const from=scopes?.[label(failed)], to=scopes?.[label(target)]
  return Boolean(key(from) && key(to) && from!==to && eligible?.some(ref => label(ref)===label(target) &&
    (ref.variant ?? 'default') === (target.variant ?? 'default')))
}
export class ExhaustedScopes {
  #until = new Map()
  block(config, failed, now) {
    const scope=config.economics?.quota?.modelScopes?.[label(failed)]
    if (!key(scope)) return false
    // A typed error need not carry a reset time. Do not invent one, or
    // blacklist a provider indefinitely: this is a bounded retry cooldown.
    const ttl=config.economics?.quota?.exhaustionTtlMs ?? 60000
    if (!Number.isSafeInteger(ttl) || ttl<=0) return false
    this.#until.set(scope,now+Math.min(ttl,300000))
    if (this.#until.size>128) this.#until.delete(this.#until.keys().next().value)
    return true
  }
  blocked(config, ref, now) {
    const scope=config.economics?.quota?.modelScopes?.[label(ref)]
    const until=this.#until.get(scope)
    if (until>now) return true
    this.#until.delete(scope); return false
  }
}
