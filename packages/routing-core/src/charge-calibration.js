// Verified provider bills only. Keep this separate from pricing tables and
// host-computed `usage.cost` fields. Joining after turn aggregation cannot
// establish which request was charged and is deliberately unsupported.
const DAY = 86400000
const positive = v => Number.isFinite(v) && v > 0
const id = v => typeof v === 'string' && v.length > 0 && v.length <= 128
function basis({ model, scope, rateCard, unit }) {
  return [model,scope,rateCard].every(id) && ['USD','credits'].includes(unit) ? JSON.stringify([model,scope,rateCard,unit]) : null
}
function insert(map,k,v,limit) {
  map.set(k,v)
  if (map.size > limit) map.delete(map.keys().next().value)
}
export class ChargeCalibration {
  #pending = new Map()
  #settled = new Map()
  #samples = new Map()
  predict(p) {
    const key = basis(p)
    if (!key || !id(p.request) || !Number.isSafeInteger(p.at) || p.at < 0 || !positive(p.estimate) ||
        this.#settled.has(p.request) || this.#pending.has(p.request)) return false
    insert(this.#pending,p.request,{ key, estimate:p.estimate, at:p.at },2048)
    return true
  }
  settle(b) {
    const p = this.#pending.get(b.request)
    if (!p || b.kind !== 'physical-request' || b.status !== 'succeeded' || !['provider-actual','mapped-bill'].includes(b.source) ||
        !positive(b.amount) || basis(b) !== p.key || !Number.isSafeInteger(b.at) || b.at < p.at || b.at-p.at > 30*DAY) return false
    const ratio = b.amount/p.estimate
    if (!positive(ratio)) return false
    this.#pending.delete(b.request)
    insert(this.#settled,b.request,true,8192)
    const values = this.#samples.get(p.key) ?? []
    values.push({ at:b.at,ratio }); if (values.length > 256) values.shift()
    insert(this.#samples,p.key,values,128)
    return true
  }
  inspect(group, now) {
    const ratios = (this.#samples.get(basis(group)) ?? []).filter(p => p.at <= now && now-p.at < 30*DAY).map(p => p.ratio).sort((a,b) => a-b)
    if (ratios.length < 12) return { factor:1, count:ratios.length, source:'insufficient' }
    const middle = Math.floor(ratios.length/2)
    const median = ratios.length%2 ? ratios[middle] : ratios[middle-1]/2+ratios[middle]/2
    return { factor:Math.max(0.8,Math.min(1.25,median)), rawFactor:median,count:ratios.length,source:'verified-charges' }
  }
}
