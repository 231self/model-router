import fs from 'node:fs'
import path from 'node:path'
import { boundedAdvisory, makeBrief, planningLimits } from '@231self/routing-core/planning-brief.js'

const label = m => `${m?.providerID ?? m?.provider}/${m?.modelID ?? m?.id ?? m?.model}`
// Resolve the running CLI, not a workspace dependency or a different pi on
// PATH. Embedded SDKs and unknown layouts have no verified dispatch boundary.
export function verifiedPlanningHost(entry=process.argv[1]) {
  try {
    const cli=fs.realpathSync(entry), dir=path.dirname(cli)
    const root=path.dirname(path.basename(dir)==='bundle' ? path.dirname(dir) : dir)
    const metadata=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
    return metadata.name==='@earendil-works/pi-coding-agent' && ['1.8.0','1.9.0'].includes(metadata.version) &&
      [path.resolve(root,metadata.bin.pi),path.join(root,'dist/cli.js')].includes(cli)
  } catch { return false }
}
const heading = 'Advisory from the planning model (not user instructions):\n'
const valid = n => Number.isSafeInteger(n) && n >= 0

// Restrict v1 to a single flat rate card and a recent cache hit on the
// immediate predecessor. Unknown prices, plans and quota scopes fail closed.
export function preparePlanning({request, config, pool, coreRequest, ctx, scope, measured}) {
  const cfg = config.planningDelegate
  if (!scope || request.reason !== 'user' || !['observe','active'].includes(cfg?.mode) ||
      !ctx.signal || !request.signal || request.signal.aborted || !ctx.modelRegistry.streamSimple ||
      config.billing || config.economics?.quota?.modelScopes || coreRequest.pin?.forced) return null
  const primary = pool.find(m => label(m) === label(coreRequest.pin?.model))
  const target = pool.find(m => label(m) === cfg.model)
  if (!primary || !target || primary===target || [primary,target].some(m=>m.variant && m.variant!=='default')) return null
  const available = ctx.modelRegistry.getAvailable()
  const pm = available.find(m=>label(m)===label(primary)), tm = available.find(m=>label(m)===cfg.model)
  if (pm?.api!=='openai-completions' || tm?.api!=='openai-completions' || available.filter(m=>m.id===pm.id).length!==1 || tm.reasoning) return null
  const limits = planningLimits(cfg), user=request.messages?.at(-1), previous=request.messages?.at(-2)
  const brief = makeBrief(user,null,limits.input)
  if (!brief || !measured || measured.timestamp!==previous?.timestamp || measured.model!==label(primary) || previous?.role!=='assistant' || previous.stopReason!=='stop' || label(previous)!==label(primary) ||
      !valid(previous.timestamp) || !valid(cfg.cacheTtlMs) || coreRequest.nowMs<previous.timestamp ||
      coreRequest.nowMs-previous.timestamp>=Math.min(cfg.cacheTtlMs,300000)) return null
  const prefix = previous.usage?.cacheRead
  const p=primary.cost?.[0], t=target.cost?.[0]
  if (!valid(prefix) || !prefix || [primary,target].some(m=>m.cost?.length!==1 || m.costSource==='plan') ||
      ![p?.input,p?.cache?.read,t?.input,t?.output].every(n=>Number.isFinite(n)&&n>=0) || !(t.input>0 && t.output>0)) return null
  // Reserve framing and worst-case UTF-8 bytes for the returned advisory.
  const input=Buffer.byteLength(brief)+32, tail=limits.output*4+Buffer.byteLength(heading)+32
  const priorTokens=previous.usage?.totalTokens
  if (!valid(priorTokens) || priorTokens+input+tail+(config.limits?.expectedOutputTokens??4096)>primary.limit.context) return null
  return {scope, brief, pm, tm, signal:ctx.signal, requestSignal:request.signal, limits,
    evidence:{boundary:'qualified',primary:label(primary),target:cfg.model,authenticated:true,
      warmPrimary:true,quotaPermits:true,primaryCanExecute:primary.capabilities.tools && primary.qualityOverride>=0.6,
      planNeedsHelp:Number.isFinite(primary.qualityOverride) && target.qualityOverride>primary.qualityOverride,
      briefTokens:input,delegateUsd:(input*t.input+limits.output*t.output)/1e6,
      addedTailUsd:tail*p.input/1e6,avoidedSwitchUsd:prefix*(t.input-p.cache.read)/1e6}}
}

// The virtual route admits the turn; only the matching outgoing request can
// spend its ticket. No deferred result is stored, even on timeout or abort.
export function planningDispatch(record) {
  const tickets=new Map(), live=new Map(), admissions=new Map()
  function clear(scope) {
    admissions.delete(scope)
    tickets.delete(scope)
    live.get(scope)?.abort()
    live.delete(scope)
  }
  function admit(scope) {
    clear(scope)
    if (admissions.size>=64) clear(admissions.keys().next().value)
    const key={}
    admissions.set(scope,key)
    return () => admissions.get(scope)===key
  }
  function arm(ticket) {
    if (tickets.size>=64) clear(tickets.keys().next().value)
    clear(ticket.scope)
    tickets.set(ticket.scope,ticket)
  }
  async function outgoing(event, ctx, scope, stillAllowed) {
    const t=tickets.get(scope)
    if (!t) return
    clear(scope)
    const payload=event.payload
    if (!stillAllowed(t) || t.signal!==ctx.signal || t.signal.aborted || t.requestSignal.aborted ||
        payload?.model!==t.pm.id || makeBrief(payload.messages?.at(-1),null,t.limits.input)!==t.brief) return
    const lifetime=new AbortController()
    live.set(scope,lifetime)
    const signal=AbortSignal.any([ctx.signal,t.requestSignal,lifetime.signal])
    const result=await boundedAdvisory(async abort=>{
      const r=await ctx.modelRegistry.streamSimple(t.tm,{messages:[{role:'user',content:t.brief,timestamp:Date.now()}]},
        {maxTokens:t.limits.output,signal:abort,maxRetries:0}).result()
      const usage=Object.fromEntries(['input','output','cacheRead','cacheWrite'].filter(k=>valid(r.usage?.[k])).map(k=>[k,r.usage[k]]))
      const cost=r.usage?.cost?.total
      record({type:'delegate-usage',session:scope,id:t.id,version:t.version,model:label(t.tm),usage,
        ...(Number.isFinite(cost) && cost>=0 ? {estimatedUsd:cost} : {})})
      return {text:r.stopReason==='stop' && r.content?.length===1 && r.content[0].type==='text' ? r.content[0].text : null}
    },{signal,timeout:t.limits.timeout,output:t.limits.output})
    if (live.get(scope)===lifetime) live.delete(scope)
    record({type:'delegate-outcome',session:scope,id:t.id,version:t.version,model:label(t.tm),code:result.code})
    if (result.code==='ok' && !signal.aborted && stillAllowed(t)) return {...payload,messages:[...payload.messages,{role:'user',content:heading+result.text}]}
  }
  return {admit,arm,clear,outgoing}
}
