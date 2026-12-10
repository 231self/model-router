import {expect,test} from 'bun:test'
import {loadCore} from '../src/wasm.js'
import {boundedAdvisory,makeBrief,OneTurnBrief,planningLimits} from '../src/planning-brief.js'

test('brief is single use, branch and target bound, expires, rejects credential-shaped content',()=>{
  const b=new OneTurnBrief()
  expect(b.set('s','mock/b','old',100)).toBe(true)
  b.set('s','mock/b','fresh',101); expect(b.take('other','mock/b',102)).toBeNull()
  expect(b.take('s','mock/b',102)).toBe('fresh');expect(b.take('s','mock/b',103)).toBeNull()
  b.set('s','mock/b','fresh',101);expect(b.take('s','mock/c',102)).toBeNull()
  b.set('s','mock/b','fresh',101);expect(b.take('s','mock/b',300101)).toBeNull()
  b.set('s','mock/b','fresh',101);b.clear('s');expect(b.take('s','mock/b',102)).toBeNull()
  const key='sk-'+ 'a'.repeat(30)
  expect(b.set('s','mock/b',key,100)).toBe(false)
  expect(makeBrief({role:'user',content:[{type:'text',text:'task'}]},'note',100)).toContain('note')
  for(const content of [key,'{"token":"fixture"}','https://user:fixture@localhost/',[{type:'toolResult',text:'payload'}],[{type:'image'}],[{type:'text',text:'ok',metadata:'no'}],'x'.repeat(65)]) expect(makeBrief({role:'user',content},null,64)).toBeNull()
  expect(JSON.stringify(b)).toBe('{}')
  expect(planningLimits({maxInputTokens:99999,maxOutputTokens:99999,timeoutMs:99999})).toEqual({input:4096,output:1024,timeout:12000})
})
test('cancel, timeout and invalid text discard the side result',async()=>{
  const c=new AbortController(), args={signal:c.signal,timeout:10,output:32}
  expect(await boundedAdvisory(async()=>({text:'draft'}),args)).toEqual({code:'ok',text:'draft'})
  expect(await boundedAdvisory(async()=>({text:'x'.repeat(150)}),args)).toEqual({code:'unusable'})
  expect(await boundedAdvisory(()=>new Promise(()=>{}),args)).toEqual({code:'timeout'})
  const pending=boundedAdvisory(()=>new Promise(()=>{}),args);c.abort();expect(await pending).toEqual({code:'cancelled'})
})
function request() {
  const model=(id,q)=>({providerID:'mock',modelID:id,qualityOverride:q,capabilities:{tools:true,input:['text']},limit:{context:128000,output:4096},cost:[{input:1,output:1}]})
  return {abi:1,kind:'primary',role:'root',pool:[model('a',0.91),model('b',0.99)],turn:{promptText:'Design the database migration plan and review the rollout.'},
    judge:{verdict:{task:'plan',complexity:4,reasoningNeed:'high',contextNeed:'small',confidence:0.99}},pin:{model:{providerID:'mock',id:'a'}},
    settings:{planningDelegate:{mode:'observe',model:'mock/b',maxExtraUsd:0.1}},
    planningEvidence:{boundary:'qualified',primary:'mock/a',target:'mock/b',warmPrimary:true,primaryCanExecute:true,planNeedsHelp:true,quotaPermits:true,
      authenticated:true,briefTokens:32,delegateUsd:0.001,addedTailUsd:0.001,avoidedSwitchUsd:0.01}}
}
test('delegate is a typed recommendation, never a substitute for a routable fallback',async()=>{
  const core=await loadCore();const req=request();const observed=core.route(req)
  expect(observed.planning).toMatchObject({recommend:'delegate',primary:'mock/a',target:'mock/b',fallback:observed.log.chosen})
  req.settings.planningDelegate.mode='off';expect(core.route(req).decision).toEqual(observed.decision)
  req.settings.planningDelegate.mode='active'
  for(const change of [{quotaPermits:false},{warmPrimary:false},{primaryCanExecute:false},{planNeedsHelp:false},{authenticated:false},{addedTailUsd:1},{briefTokens:4097},{boundary:'unknown'}]) {
    const result=core.route({...req,planningEvidence:{...req.planningEvidence,...change}})
    expect(result.planning.recommend).not.toBe('delegate');expect(result.decision).toEqual(observed.decision)
  }
  req.pin.forced=true;expect(core.route(req).planning.reason).toBe('not-automatic-root')
  req.kind='compact-probe';expect(core.route(req).planning).toBeUndefined()
})
