import { expect,test } from 'bun:test'
import { quotaRejection,scopedBackup,ExhaustedScopes } from '../src/quota-retry.js'
import { planRoute } from '../../pi-router/src/adapter.js'
const error={status:429,response:{body:JSON.stringify({error:{code:'insufficient_quota'}})}}
const failed={providerID:'mock',id:'a'}, backup={providerID:'mock',id:'b'}
const config={economics:{quota:{modelScopes:{'mock/a':'billing-a','mock/b':'billing-b','mock/c':'billing-a'}}}}
test('confirmed scope exhaustion excludes only that account and expires',()=>{
  expect(quotaRejection(error)).toBe(true)
  for(const unknown of [{status:429,message:'quota exhausted'}, {status:500,code:'insufficient_quota'},{status:429,response:{body:'not json'}}]) expect(quotaRejection(unknown)).toBe(false)
  expect(scopedBackup(config,failed,backup,[backup])).toBe(true)
  expect(scopedBackup(config,failed,{providerID:'mock',id:'c'},[{providerID:'mock',id:'c'}])).toBe(false)
  expect(scopedBackup(config,failed,backup,[])).toBe(false)
  const blocked=new ExhaustedScopes();blocked.block(config,failed,100)
  expect(blocked.blocked(config,{providerID:'mock',id:'c'},105)).toBe(true)
  expect(blocked.blocked(config,backup,105)).toBe(false)
  expect(blocked.blocked(config,failed,60100)).toBe(false)
})
test('Pi uses only its offered pre-output retry; one budget for quota and prefill',()=>{
  const request={reason:'retry',failed:{error,message:{content:[]}}}
  const options={request,config:{backup,quotaMode:'active',quotaBackupEligible:true}}
  const result=planRoute(options);expect(result.kind).toBe('backup')
  expect(planRoute({...options,state:result.state}).kind).toBe('keep')
  expect(planRoute({...options,state:result.state,request:{...request,failed:{message:{errorMessage:'prefill_memory_exceeded'}}}}).kind).toBe('stop')
  expect(planRoute({...options,state:{toolsDone:true}}).kind).toBe('keep')
  for(const content of [null,[{type:'text',text:'already emitted'}]]) expect(planRoute({...options,request:{...request,failed:{error,message:{content}}}}).kind).toBe('keep')
  for(const quotaMode of ['observe','off']) expect(planRoute({...options,config:{...options.config,quotaMode}}).kind).toBe('keep')
})
