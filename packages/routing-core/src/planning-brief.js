import { SECRET_PATTERNS } from './redaction.js'

const cap = (n, fallback, max) => Number.isSafeInteger(n) && n > 0 ? Math.min(n,max) : fallback
export function planningLimits(config = {}) {
  return { input:cap(config.maxInputTokens,2048,4096), output:cap(config.maxOutputTokens,512,1024),
    timeout:cap(config.timeoutMs,8000,12000) }
}

// The limits bound work before regex processing. A secret-shaped brief is
// rejected rather than partially redacted: recognizing a private-key header,
// for example, is not enough to identify every byte that follows it.
function allowed(text) {
  return typeof text === 'string' && text.length <= 16384 && !SECRET_PATTERNS.some(([,re])=>re.test(text)) &&
    !/\b(?:authorization["']?\s*:|bearer\s+\S+|(?:api[_-]?key|password|passwd|secret|token)["']?\s*[:=]\s*\S+)/i.test(text) &&
    !/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i.test(text)
}
export class OneTurnBrief {
  #scopes = new Map()
  set(scope, target, text, now) {
    this.clear(scope)
    if (!scope || !target || !allowed(text) || !text.trim() || !Number.isSafeInteger(now)) return false
    this.#scopes.set(scope,{target,text,at:now})
    if(this.#scopes.size>32) this.#scopes.delete(this.#scopes.keys().next().value)
    return true
  }
  clear(scope) { this.#scopes.delete(scope) }
  take(scope, target, now) {
    const e=this.#scopes.get(scope);this.clear(scope)
    return e && e.target===target && now>=e.at && now-e.at<300000 ? e.text : null
  }
}

/** Pass only the latest user message, never a transcript. Structured blocks
 * with extra fields are not text fragments (they may be tool/host metadata).
 * Count UTF-8 bytes conservatively for the tested byte-tokenized APIs. */
export function makeBrief(user, extra, inputCap) {
  if (user?.role!=='user') return null
  let text=user.content
  if (Array.isArray(text)) {
    if (!text.length || text.length>16 || text.some(p=>p?.type!=='text' || typeof p.text!=='string' || p.text.length>16384 || Object.keys(p).some(k=>k!=='type'&&k!=='text'))) return null
    text=text.map(p=>p.text).join('\n')
  }
  if (!allowed(text) || !text.trim() || (extra!=null && !allowed(extra))) return null
  const prompt=extra ? `${text}\n\nAdditional user-supplied planning brief:\n${extra}` : text
  return Buffer.byteLength(prompt)<=inputCap ? prompt : null
}

/** Bound one already-authorized transient operation. If the provider ignores
 * cancellation, its late result cannot enter the primary request. */
export async function boundedAdvisory(run, { signal, timeout, output }) {
  if (!signal || signal.aborted) return { code:'cancelled' }
  const controller=new AbortController()
  let finish
  const stopped=new Promise(resolve=>{finish=resolve})
  const stop=code=>{ finish({code}); controller.abort() }
  const cancel=()=>stop('cancelled')
  signal.addEventListener('abort',cancel,{once:true})
  const timer=setTimeout(()=>stop('timeout'),Math.min(timeout,12000))
  try {
    const result=await Promise.race([stopped, Promise.resolve().then(()=>controller.signal.aborted ? null : run(controller.signal)).then(r=>{
      if (controller.signal.aborted) return {code:signal.aborted?'cancelled':'timeout'}
      if (!allowed(r?.text) || !r.text.trim() || Buffer.byteLength(r.text)>output*4) return {code:'unusable'}
      return {code:'ok',text:r.text}
    },()=>({code:'failed'}))])
    return signal.aborted?{code:'cancelled'}:result
  } finally {clearTimeout(timer);signal.removeEventListener('abort',cancel)}
}
