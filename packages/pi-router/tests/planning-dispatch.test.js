import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planningDispatch, verifiedPlanningHost } from '../src/planning.js'

test('only verified Pi CLI releases can dispatch',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'planning-host-'))
  try {
    const cli=path.join(root,'dist/bundle/cli.js')
    fs.mkdirSync(path.dirname(cli),{recursive:true});fs.writeFileSync(cli,'')
    for (const version of ['1.8.0','1.9.0','1.7.0','2.0.0']) {
      fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'@earendil-works/pi-coding-agent',version,bin:{pi:'dist/bundle/cli.js'}}))
      expect(verifiedPlanningHost(cli)).toBe(['1.8.0','1.9.0'].includes(version))
    }
  } finally {fs.rmSync(root,{force:true,recursive:true})}
})

// Exercise one installed extension, not two independent plugin instances.
function session(dispatch, scope) {
  const signal=new AbortController().signal
  const pm={provider:'p',id:'primary'}, tm={provider:'q',id:'delegate'}
  let reply, started
  const sent=new Promise(r=>{started=r})
  const ctx={signal,modelRegistry:{streamSimple:(model,context,options)=>{
    expect(model).toEqual(tm)
    expect(context.messages.map(m=>m.content)).toEqual([scope])
    expect(options.maxTokens).toBe(64)
    started()
    return {result:()=>new Promise(r=>{reply=text=>r({content:[{type:'text',text}],stopReason:'stop',usage:{output:2}})})}
  }}}
  const event={payload:{model:pm.id,messages:[{role:'user',content:scope}]}}
  dispatch.arm({scope,brief:scope,pm,tm,signal,requestSignal:signal,limits:{input:128,output:64,timeout:500}})
  return {started:sent, reply:text=>reply(text), run:()=>dispatch.outgoing(event,ctx,scope,()=>true)}
}

test('overlapping sessions receive only their own result, even in reverse completion order',async()=>{
  const rows=[], dispatch=planningDispatch(r=>rows.push(r))
  const a=session(dispatch,'A'), b=session(dispatch,'B')
  const first=a.run(), second=b.run()
  await Promise.all([a.started,b.started]); b.reply('note B')
  expect((await second).messages.at(-1).content).toEndWith('note B')
  a.reply('note A');expect((await first).messages.at(-1).content).toEndWith('note A')
  expect(await a.run()).toBeUndefined()
  expect(rows.map(r=>r.session)).toEqual(['B','B','A','A'])
  expect(JSON.stringify(rows)).not.toContain('note')
})

test('superseding one in-flight ticket discards its late result without cancelling the other session',async()=>{
  const dispatch=planningDispatch(()=>{}), a=session(dispatch,'A'), b=session(dispatch,'B')
  const first=a.run(), second=b.run()
  await Promise.all([a.started,b.started]); dispatch.clear('A'); a.reply('late'); b.reply('current')
  expect(await first).toBeUndefined();expect((await second).messages.at(-1).content).toEndWith('current')
})
