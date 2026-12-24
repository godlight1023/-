import { test, expect } from '@playwright/test'
const STORAGE_KEY = 'a-share-simulation-mvp-v1'
const OPENING_KEY = 'qinghe.opening-portfolio.v1'

test.beforeEach(async ({ page }) => {
  // Isolate the manual historical UI from the independent automatic scheduler.
  await page.clock.install({ time: new Date('2026-12-17T12:00:00+08:00') })
  await page.route('http://127.0.0.1:8765/**', route => route.abort('blockedbyclient'))
  await page.route('http://127.0.0.1:8766/**', route => route.abort('blockedbyclient'))
  await page.goto('/')
  await page.evaluate(keys => keys.forEach(key=>localStorage.removeItem(key)), [STORAGE_KEY,OPENING_KEY])
  await page.reload()
  await page.getByRole('button',{name:'总览',exact:true}).click()
})

test('manual limit order reserves, fills on next observation, enforces T+1 and persists', async ({ page }) => {
  await expect(page.getByTestId('cursor-date')).toHaveText('2026-06-04')
  await page.getByRole('button', {name:'新建委托'}).click()
  await page.getByLabel('委托股票').selectOption('000001')
  await page.getByLabel('委托限价').fill('9.70')
  await page.getByLabel('委托数量').fill('100')
  await page.getByRole('button',{name:'提交限价委托'}).click()
  await expect(page.getByRole('status')).toContainText('待撮合')
  const first = await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),STORAGE_KEY)
  expect(first.account.orders).toHaveLength(1)
  expect(first.account.orders[0].status).toBe('pending')
  expect(first.account.cash).toBe(100000)
  await page.getByRole('button',{name:/推进下一交易日/}).click()
  await expect(page.getByTestId('cursor-date')).toHaveText('2026-06-05')
  await page.getByRole('button',{name:'委托与成交'}).click()
  await expect(page.getByText('已成交',{exact:true})).toBeVisible()
  const afterFill=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),STORAGE_KEY)
  expect(afterFill.account.trades).toHaveLength(1)
  expect(afterFill.account.positions[0].quantity).toBe(100)
  expect(afterFill.account.trades[0].fees).toBeGreaterThan(0)
  await page.getByRole('button',{name:'持仓',exact:true}).click()
  await page.getByRole('button',{name:'卖出',exact:true}).click()
  await page.getByLabel('委托数量').fill('100')
  await page.getByRole('button',{name:'提交限价委托'}).click()
  await expect(page.getByRole('alert')).toContainText('T+1')
  await page.reload()
  await page.getByRole('button',{name:'总览',exact:true}).click()
  await expect(page.getByTestId('cursor-date')).toHaveText('2026-06-05')
  const restored=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),STORAGE_KEY)
  expect(restored.account.trades).toHaveLength(1)
})


test('opening holdings are valued as contributed capital before trading starts', async ({page})=>{
  await page.getByRole('button',{name:'录入期初持仓'}).click()
  await page.getByLabel('期初股票').selectOption('000001')
  await page.getByLabel('期初数量').fill('300')
  await page.getByLabel('历史每股成本').fill('7.25')
  await page.getByLabel('持仓取得日').fill('2026-06-03')
  await page.getByRole('button',{name:'保存期初持仓'}).click()
  const saved=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),STORAGE_KEY)
  expect(saved.account.cash).toBe(100000)
  expect(saved.account.positions[0].quantity).toBe(300)
  expect(saved.account.startingCapital).toBeGreaterThan(100000)
  await page.getByRole('button',{name:'持仓',exact:true}).click()
  await expect(page.getByText('000001',{exact:true})).toBeVisible()
})

test('strategy generation and independent backtest are functional', async ({page})=>{
  await page.getByRole('button',{name:'策略实验室'}).click()
  await expect(page.getByText('当前游标信号')).toBeVisible()
  await page.getByRole('button',{name:'批量生成次日委托'}).click()
  await expect(page.getByRole('status')).toContainText('策略处理完成')
  await page.getByRole('button',{name:'策略回测'}).click()
  await page.getByRole('button',{name:'运行完整区间回测'}).click()
  await expect(page.getByText('回测交易明细')).toBeVisible()
  const saved=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),STORAGE_KEY)
  expect(saved.account.history).toHaveLength(1)
})

test('CSV import validates, isolates synthetic data, and creates a user-labeled account', async ({page})=>{
  const dates=[];let d=new Date('2026-01-05T00:00:00Z')
  while(dates.length<35){if(![0,6].includes(d.getUTCDay()))dates.push(d.toISOString().slice(0,10));d.setUTCDate(d.getUTCDate()+1)}
  const csv='date,open,high,low,close,volume\n'+dates.map((date,i)=>`${date},${10+i/100},${10.2+i/100},${9.9+i/100},${10.1+i/100},100000`).join('\n')
  await page.getByRole('button',{name:'数据中心'}).click()
  await page.getByLabel('数据来源').fill('E2E synthetic fixture')
  await page.getByLabel('已核验数据').check()
  await page.getByLabel('CSV文件').setInputFiles({name:'fixture.csv',mimeType:'text/csv',buffer:Buffer.from(csv)})
  page.on('dialog',dialog=>dialog.accept())
  await page.getByRole('button',{name:'导入CSV并新建单股账户'}).click()
  await expect(page.getByTestId('cursor-date')).toHaveText(dates[33])
  const saved=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),STORAGE_KEY)
  expect(saved.mode).toBe('csv');expect(saved.imported.bars).toHaveLength(35);expect(saved.imported.source).toBe('E2E synthetic fixture')
})


test('screenshot opening account remains separate, cash explicit, ETF-safe and persistent',async({page})=>{
 await page.goto('/')
 await page.getByRole('button',{name:'期初持仓',exact:true}).click()
 await expect(page.getByTestId('opening-portfolio')).toBeVisible()
 await expect(page.getByText('3 只股票 · 6 只 ETF',{exact:false})).toBeVisible()
 await expect(page.getByTestId('opening-cash')).toContainText('待确认')
 await expect(page.getByTestId('opening-total-assets')).toContainText('待确认')
 await expect(page.getByTestId('opening-simulation-pnl')).toContainText('¥0.00')
 for(const code of ['300274','300682','600703','159609','159752','159770','159915','513330','588000']) await expect(page.getByTestId(`opening-holding-${code}`)).toBeVisible()
 await expect(page.getByTestId('opening-portfolio').getByRole('button',{name:/委托|买入|卖出/})).toHaveCount(0)
 await page.getByRole('textbox',{name:'期初可用现金'}).fill('')
 await page.getByRole('button',{name:'确认期初现金'}).click()
 await expect(page.getByRole('alert')).toContainText('明确填写')
 await page.getByRole('textbox',{name:'期初可用现金'}).fill('0')
 await page.getByRole('button',{name:'确认期初现金'}).click()
 await expect(page.getByTestId('opening-cash')).toContainText('¥0.00')
 await expect(page.getByTestId('opening-total-assets')).toContainText('¥47,246.00')
 const keySaved=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),OPENING_KEY)
 expect(keySaved.cash).toBe(0);expect(keySaved.cashConfirmed).toBe(true);expect(keySaved.holdings).toHaveLength(9)
 await page.reload()
 await page.getByRole('button',{name:'期初持仓',exact:true}).click()
 await expect(page.getByTestId('opening-total-assets')).toContainText('¥47,246.00')
 const restored=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),OPENING_KEY)
 expect(restored.holdings.map(row=>row.code)).toEqual(keySaved.holdings.map(row=>row.code))
 expect(restored.cashConfirmed).toBe(true)
})

test('opening holdings quote shortcut sends all nine correctly prefixed codes, no account data',async({page})=>{
 let requestUrl=''
 await page.route('http://127.0.0.1:8765/quote?**',async route=>{
  requestUrl=route.request().url()
  const quotes={}
  const rows=[['300274','阳光电源',67.66,67.37,2000],['300682','朗新科技',8.24,8.16,2000],['600703','三安光电',8.03,8.01,2000],['159609','光伏ETF浦银',.381,.384,2000],['159752','新能源ETF申万菱信',.443,.441,2000],['159770','机器人ETF天弘',.949,.935,2000],['159915','创业板ETF易方达',2.413,2.378,2000],['513330','恒生互联网ETF华夏',.288,.288,2000],['588000','科创50ETF华夏',1.430,1.419,2000]]
  for(const [code,name,price,prevClose,vol] of rows)quotes[code]={code,name,source:'tencent-qt',timestamp:'2026-12-17T12:00:00+08:00',price,prevClose,open:price,high:price,low:price,change:price-prevClose,changePct:(price/prevClose-1)*100,volume:vol,amount:price*vol}
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,source:'tencent-qt',fetchedAt:new Date().toISOString(),quotes})})
 })
 await page.goto('/')
 await page.getByRole('button',{name:'期初持仓',exact:true}).click()
 await page.getByRole('button',{name:'查看这9只持仓行情'}).click()
 await expect(page.getByLabel('行情代码')).toHaveValue('300274,300682,600703,159609,159752,159770,159915,513330,588000')
 await page.getByRole('button',{name:'获取行情快照'}).click()
 await expect(page.getByTestId('quote-600703')).toContainText('三安光电')
 await expect(page.getByTestId('quote-159609')).toContainText('0.381')
 await expect(page.getByTestId('quote-513330')).toContainText('0.288')
 const requested=new URL(requestUrl).searchParams.get('codes').split(',')
 expect(requested).toEqual(['300274','300682','600703','159609','159752','159770','159915','513330','588000'])
 expect(requestUrl).not.toMatch(/quantity|cost|cash/i)
})


