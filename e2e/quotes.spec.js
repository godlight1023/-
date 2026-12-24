import { test, expect } from '@playwright/test'
const KEY='a-share-simulation-mvp-v1'
const endpoint='http://127.0.0.1:8765/quote?**'
const payload=()=>({ok:true,source:'tencent-qt',fetchedAt:new Date().toISOString(),quotes:{
 '000001':{code:'000001',name:'平安银行',source:'tencent-qt',timestamp:'2026-12-16T15:00:00+08:00',rawTimestamp:'20261216150000',price:11.85,prevClose:11.91,open:11.88,high:11.95,low:11.85,change:-.06,changePct:-.5038,volume:114326300,amount:1359371444},
 '600519':{code:'600519',name:'贵州茅台',source:'tencent-qt',timestamp:'2026-12-16T15:00:00+08:00',rawTimestamp:'20261216150000',price:1514.02,prevClose:1525,open:1521.11,high:1528.85,low:1503.88,change:-10.98,changePct:-.72,volume:2820900,amount:4272482854}
}})
test.beforeEach(async ({page})=>{
 await page.clock.install({time:new Date('2026-12-17T12:00:00+08:00')})
 await page.route('http://127.0.0.1:8765/**',route=>route.abort('blockedbyclient'))
 await page.route('http://127.0.0.1:8766/**',route=>route.abort('blockedbyclient'))
})
test('read-only quote panel marks old snapshots stale, sends codes only, and never mutates account',async({page})=>{
 let calls=0,requestInfo
 await page.route(endpoint,async route=>{
  calls++;requestInfo={url:route.request().url(),body:route.request().postData(),method:route.request().method()}
  await route.fulfill({status:200,contentType:'application/json',headers:{'access-control-allow-origin':'http://127.0.0.1:5173'},body:JSON.stringify(payload())})
 })
 await page.goto('/')
 await page.getByRole('button',{name:'行情快照',exact:true}).click()
 expect(calls).toBe(0)
 const before=await page.evaluate(key=>localStorage.getItem(key),KEY)
 await page.getByRole('button',{name:'获取行情快照',exact:true}).click()
 await expect(page.getByTestId('quote-000001')).toContainText('平安银行')
 await expect(page.getByTestId('quote-600519')).toContainText('贵州茅台')
 await expect(page.getByTestId('quote-000001')).toContainText('陈旧 / 历史快照')
 expect(calls).toBe(1)
 expect(requestInfo.method).toBe('GET');expect(requestInfo.body).toBe(null)
 expect(new URL(requestInfo.url).searchParams.get('codes')).toBe('000001,600519')
 expect(await page.evaluate(key=>localStorage.getItem(key),KEY)).toBe(before)
 await page.getByLabel('每30秒刷新行情').check()
 await page.getByRole('button',{name:'总览',exact:true}).click()
 await page.getByRole('button',{name:'行情快照',exact:true}).click()
 await expect(page.getByLabel('每30秒刷新行情')).not.toBeChecked()
 expect(calls).toBe(1)
})
test('quote adapter failure is explicit and there is no fabricated fallback',async({page})=>{
 let calls=0
 await page.route(endpoint,async route=>{calls++;await route.fulfill({status:502,contentType:'application/json',body:JSON.stringify({ok:false,error:'upstream test failure'})})})
 await page.goto('/');await page.getByRole('button',{name:'行情快照',exact:true}).click()
 await page.getByRole('button',{name:'获取行情快照',exact:true}).click()
 await expect(page.getByRole('alert')).toContainText('行情请求失败')
 await expect(page.getByRole('alert')).toContainText('upstream test failure')
 await expect(page.getByTestId('quote-000001')).toHaveCount(0)
 await expect(page.getByLabel('每30秒刷新行情')).not.toBeChecked()
 expect(calls).toBe(1)
})
