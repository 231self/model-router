import { expect, test } from 'bun:test'
import { ChargeCalibration } from '../src/charge-calibration.js'
const group = {model:'mock/paid',scope:'a',rateCard:'v1',unit:'USD'}
const estimate = { ...group,request:'1',at:100,estimate:1 }
const bill = { ...group,request:'1',at:200,amount:1.5,status:'succeeded',kind:'physical-request',source:'provider-actual' }
test('zero, duplicate, stale, mixed and unverified charges never train a factor', () => {
  const c = new ChargeCalibration()
  expect(c.predict(estimate)).toBe(true)
  for (const bad of [{status:'error'},{kind:'turn'},{unit:'credits'},{scope:'b'},{source:'host-estimate'},{model:'mock/other'},{rateCard:'v2'},{at:50},{amount:0},{at:31*86400000}]) expect(c.settle({...bill,...bad})).toBe(false)
  expect(c.inspect(group,300)).toEqual({factor:1,count:0,source:'insufficient'})
  expect(c.settle(bill)).toBe(true)
  expect(c.settle(bill)).toBe(false)
  expect(c.predict(estimate)).toBe(false)
  expect(c.inspect(group,300).factor).toBe(1)
})
test('held-out predictions improve only after minimum comparable sample count', () => {
  const c = new ChargeCalibration()
  for (let i=0;i<12;i++) {
    expect(c.inspect(group,300).factor).toBe(1)
    const request=String(i)
    c.predict({...estimate,request,estimate:10+i}); c.settle({...bill,request,amount:(10+i)*(i===11?10:1.3)})
  }
  const {factor,count,rawFactor}=c.inspect(group,300)
  expect(count).toBe(12); expect(factor).toBe(1.25); expect(rawFactor).toBeCloseTo(1.3,8)
  for (const [prediction,actual] of [[20,26],[40,51],[10,13]]) expect(Math.abs(factor*prediction-actual)).toBeLessThan(Math.abs(prediction-actual))
  expect(c.inspect({...group,scope:'other'},300).factor).toBe(1)
  expect(c.inspect(group,31*86400000).count).toBe(0)
})
