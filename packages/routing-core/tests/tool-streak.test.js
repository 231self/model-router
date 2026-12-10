import { expect, test } from 'bun:test'
import { ToolStreak } from '../src/tool-streak.js'
import { loadCore } from '../src/wasm.js'

const failure = { executed: true, failed: true }
function execute(s, scope, id, args = { file: 'synthetic' }, end = failure) {
  s.start(scope, id, 'check', args, 2000); s.finish(scope, id, end, 2000)
}
test('distinct executions of one action, source order, one-shot consumption', () => {
  const s = new ToolStreak()
  s.start('branch','0','check',{ a:1,b:2 },2000)
  execute(s,'branch','1',{ b:2,a:1 }); execute(s,'branch','2',{ a:1,b:2 })
  s.finish('branch','2',failure,2000); s.finish('branch','0',failure,2000)
  expect(s.consume('branch',2001)).toBe(3)
  expect(s.consume('branch',2001)).toBe(0)
  expect(JSON.stringify(s)).toBe('{}')
})
test('parallel progress, unknown ends, rejected tools, scopes and expiry break the streak', () => {
  const s = new ToolStreak()
  for (let i=0;i<3;i++) execute(s,'a',String(i))
  expect(s.consume('b',2001)).toBe(0)
  execute(s,'a','3',{ file:'changed' })
  expect(s.consume('a',2001)).toBe(1)
  for (const end of [{ executed:false, failed:true },{ executed:true, failed:false }]) {
    execute(s,'a','0'); execute(s,'a','1',{ file:'synthetic' },end)
    expect(s.consume('a',2001)).toBe(0)
  }
  execute(s,'a','0'); s.start('a','1','check',{},2000)
  expect(s.consume('a',2001)).toBe(0)
  execute(s,'a','0'); s.finish('a','missing',failure,2000)
  expect(s.consume('a',2001)).toBe(0)
  execute(s,'a','0'); expect(s.consume('a',302001)).toBe(0)
  execute(s,'a','0',{ file:'x'.repeat(5000) }); expect(s.consume('a',2001)).toBe(0)
})
test('qualified recovery can release a soft cache pin but never the user pin', async () => {
  const core = await loadCore()
  const model = (id,quality) => ({ providerID:'mock', modelID:id, qualityOverride:quality,
    capabilities:{ tools:true, input:['text'] }, limit:{context:100000,output:4096},cost:[{ input:1,output:2 }] })
  const req = { abi:1, nowMs:2000, kind:'primary', turn:{promptText:'continue',recoveryFailures:3},
    pool:[model('baseline',0.91),model('strong',0.99)], pin:{model:{providerID:'mock',id:'baseline'},since:1000,lastTurnAt:1900},
    settings:{judge:{enabled:false},pin:{mode:'cache'},loopEscalation:{mode:'observe'}} }
  const shadow = core.route(req)
  expect(shadow.decision.id).toBe('baseline'); expect(shadow.log.loopRecovery.proposed).toBe('mock/strong')
  req.settings.loopEscalation.mode='active'
  expect(core.route(req).decision.id).toBe('strong')
  req.pin.forced=true
  expect(core.route(req).decision.id).toBe('baseline')
  req.pin.forced=false; req.pool[1].qualityOverride=0.91
  expect(core.route(req).decision.id).toBe('baseline')
})
