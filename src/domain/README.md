# A 股模拟规则与可解释趋势信号

> 仅用于模拟、教学及可复现研究。不是实盘交易接口、全市场合规引擎或收益保证；不寻找或承诺“最佳盈利点”。本目录其他模块由主控分别维护，本文只描述 `tradingRules.js` 与 `strategyEngine.js`。

## 支持范围和依据

- 规则校验 MVP **仅支持普通沪深主板和创业板股票、限价委托**。代码白名单前缀：主板 `600/601/603/605/000/001/002/003`，创业板 `300/301`；仍需可信证券元数据确认，不能只靠代码识别风险状态。
- 主动拒绝：ST / 风险警示、退市整理、科创板、北交所、基金等其他证券、市价委托、已标记停牌、上市前五个交易日、显式不限涨跌幅阶段。必须提供 `instrument.isST: false`，缺失时按未知风险拒绝。元数据准确性由调用方保证。
- 上交所来源：[《上海证券交易所交易规则（2026年修订）》发布通知与附件](https://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml)，2026-04-24 发布，**2026-07-06 生效**。实现前已核对正文附件及暂缓实施附件，不把 2023 版当作当前依据。
- 上交所正文相关条款：3.1.4（交收前不得卖出，回转交易除外）、3.3.8（100 股整手和零股余额一次性卖出）、3.3.11（A 股最小价位）、3.3.13 / 3.3.17（涨跌幅与取整）。这不是对全市场规则完整覆盖的声明；创业板 20% 作为可配置 MVP 模拟参数，接入实盘/其他历史日期前应另行核验深交所当期规则。
- **科创板不是 100 股一刀切**：正文 6.7 规定限价申报 200 股起；本 MVP 不支持科创板，不能通过修改 `lotSize` 宣称已支持其 1 股递增及其他专属规则。
- 交易日历、上海时区转换、除权除息后的涨跌停参考价、停复牌及风险标记、行情清洗由调用方提供。模块不调用系统时钟，不联网，不猜测下一交易日，也不会因为只传了日期便验证当天确实开市。
- 价格笼子、竞价时段、完整单笔数量限制差异、盘后交易、逐笔盘口、排队、部分成交、撤单流水和券商权限未建模。`maxOrderQuantity` 是可配置模拟安全上限，不应解释为已完整覆盖各板块单笔申报上限。

## 导出 API

```js
// tradingRules.js
DEFAULT_TRADING_CONFIG
getSellableQuantity(position, tradeDate, config = {}) // number；非法输入抛错
normalizeOrderQuantity(quantity, config = {})        // number；向下整手取整
getPriceLimits(previousClose, config = {})           // { upper, lower, limitRate, tickSize }
estimateFees({ side, price, quantity }, config = {}) // 见下文费用返回字段
applySlippage(price, side, config = {})              // number
validateOrder(order, context, config = {})           // 校验结果，常规非法输入以 errors 返回

// strategyEngine.js
DEFAULT_STRATEGY_CONFIG
generateTrendSignal(bars, context = {}, config = {}) // 可解释信号；非法输入抛错
```

所有函数同步、确定性、无 I/O、不更改输入，无第三方运行依赖。基础函数遇到非法数字、日期或不一致持仓抛错；`validateOrder` 聚合可展示的 `{ code, message }[]`。不要把字符串金额/股数依靠隐式转换传入，UI/CSV 边界层应先完成解析。

### 统一规则配置（扁平对象）

| 字段 | 默认值 | 说明 |
| --- | ---: | --- |
| `lotSize` | `100` | 整手数量，正整数；不意味着改此参数可覆盖其他板块 |
| `tickSize` | `0.01` | 价格最小变动单位，最多八位小数 |
| `mainLimitRate` | `0.10` | 普通主板模拟涨跌幅 |
| `chinextLimitRate` | `0.20` | 创业板模拟涨跌幅 |
| `commissionRate` | `0.0003` | 双向成交额佣金比例 |
| `minCommission` | `5` | 每笔完整成交最低佣金，人民币元 |
| `stampDutyRate` | `0.0005` | 只在卖出侧估算 |
| `transferFeeRate` | `0.00001` | 买卖双向估算 |
| `slippageBps` | `0` | 不利滑点，1 bps = 0.0001；必须小于 10000 |
| `tPlusOne` | `true` | 默认锁定当日买入；`false` 仅用于研究对照，不代表 A 股允许 T+0 |
| `allowOddLotSell` | `true` | 允许一次性处理剩余零股 |
| `maxOrderQuantity` | `1000000` | 模拟安全上限，调用方可按板块进一步收紧 |

以上费率为**用户指定的可配置模拟假设**，不是截至某日覆盖全部券商、交易品种与收费方式的断言。每个费用分项按人民币分四舍五入；手续费按一笔完整成交估计，不累积计算真实券商部分成交最低佣金，不另加佣金内含规费。零成交数量不收最低佣金。

费用返回：`{ turnover, commission, stampDuty, transferFee, total, cashRequired, netProceeds }`。

- `turnover` = 价格 × 数量；`total` = 三项费用合计。
- 买入 `cashRequired = turnover + total`，`netProceeds = 0`。
- 卖出 `netProceeds = turnover - total`，`cashRequired = 0`。极小零股成交可能费用大于成交额，净收入可能为负；校验器会要求可用现金足以覆盖差额，否则返回 `INSUFFICIENT_CASH_FOR_SELL_FEES`，账户层仍须按最终成交费用再次保证余额非负。
- 全部金额单位为元；策略中 `Pct` 参数为小数比例，不是百分数点。

### T+1 持仓契约

```js
const position = {
  quantity: 350,
  frozenQuantity: 50, // 已被冻结的可卖股份；不是买入冻结现金
  lots: [
    { quantity: 250, acquiredDate: '2026-12-15' },
    { quantity: 100, acquiredDate: '2026-12-16' },
  ],
}
getSellableQuantity(position, '2026-12-16') // 200
getSellableQuantity(position, '2026-12-17') // 300（日期为调用方确认的交易日）
```

- `lots` 为当前剩余持仓批次，不是历史累计买入；合计必须等于 `quantity`，不能有未来批次。按 `acquiredDate < tradeDate` 解锁。
- 无 `lots` 时，必须提供 `{ quantity, todayBoughtQuantity, frozenQuantity? }`；历史导入仓可显式给 `todayBoughtQuantity: 0`。此简化格式必须由账户在换日时滚动，不会自动把昨天传入的当日数量归零。
- 两种格式同时存在时，当日买入数量必须一致。未知持仓取得日期不自动视为可卖。
- 卖出通常为 100 股整数倍；零股只在持仓全部解锁且未被冻结时允许，并要求本单包含完整零股余数。例如持仓 250 股，可卖 50、100、150、200 或 250；不能拆成两个 25 股卖出。这是对混合锁定/冻结仓的保守 MVP 策略。
- `normalizeOrderQuantity(255)` 返回 200；它只是显式建议函数，`validateOrder` 不会静默把非法委托数量改成合法数量。

### 涨跌停与滑点

```js
getPriceLimits(10)                       // { upper: 11, lower: 9, limitRate: .1, tickSize: .01 }
getPriceLimits(10, { board: 'chinext' }) // { upper: 12, lower: 8, limitRate: .2, tickSize: .01 }
getPriceLimits(10.05).upper              // 11.06：四舍五入到分
getPriceLimits(0.04)                     // upper .05 / lower .03：至少一个 tick
applySlippage(10, 'buy', { slippageBps: 5 })  // 10.01：向上取 tick
applySlippage(10, 'sell', { slippageBps: 5 }) // 9.99：向下取 tick
```

`getPriceLimits` 单独支持 `{ limitRate, priceLimitExempt }`：显式豁免返回上下限 `null`，但订单校验仍拒绝该阶段，防止把“无日涨跌幅”误解为“无有效申报价格限制”。前收盘价应为交易所给定的当日涨跌停参考价，不能直接拿跨除权的未调整旧收盘价。

### 订单校验集成示例

```js
import { validateOrder, estimateFees } from './tradingRules.js'

const config = { slippageBps: 5, stampDutyRate: .0005, transferFeeRate: .00001 }
const order = { symbol: '600000', side: 'buy', quantity: 100, price: 10, type: 'limit' }
const context = {
  tradeDate: '2026-12-16',
  instrument: {
    symbol: '600000', board: 'main', isST: false,
    type: 'stock', isSuspended: false, listingTradingDays: 100,
  },
  previousClose: 10,
  availableCash: 2000, // 已减去其他待成交买单冻结现金
  position: { quantity: 0, todayBoughtQuantity: 0, frozenQuantity: 0 },
  marketPrice: 9.98, // 可省略；只是估价参考，不代表盘口可成交价
}
const result = validateOrder(order, context, config)
// {
//   valid: true,
//   errors: [], warnings: [{ code: 'SIMULATION_ONLY', message: '...' }],
//   estimatedFees: {...}, executionPrice: 9.99,
//   sellableQuantity: null,
//   priceLimits: { upper: 11, lower: 9, limitRate: .1, tickSize: .01 }
// }

if (!result.valid) console.log(result.errors.map(item => item.message))
// 账户撮合后应按最终 fillPrice 重新计费，而非直接使用委托时估费：
const fees = estimateFees({ side: 'buy', price: 9.99, quantity: 100 }, config)
// fees.cashRequired = 1004.01
```

重要语义：

1. **`valid` 仅表示通过本模块已覆盖的委托检查，不表示成交**。缺报价有 `NO_MARKET_QUOTE`，涨跌停有 `AT_PRICE_LIMIT`，滑点后不满足限价有 `LIMIT_NOT_MARKETABLE`；这些委托可以等待，但账户撮合层不能把警告当作已成交。
2. `executionPrice` 是受限价及日价格范围约束的**估费价格**，不是预测价或真实成交价。`applySlippage` 本身不截断，撮合层应独立判断开盘/盘口和限价能否成交，不可将被截断的估价用于伪造成交。
3. 买入现金检查按**委托价格上限加全部费用**，不是较低参考行情价，避免挂单过量；实际成交后再释放多余冻结金额。
4. 在途买单冻结现金由 `availableCash` 体现；在途卖单冻结股份由 `position.frozenQuantity` 体现。撮合自己的挂单时，应先释放本单冻结再校验，同时保留其他挂单冻结，避免重复计数。
5. 常见错误码：`INVALID_CONFIG`、`INVALID_TRADE_DATE`、`UNSUPPORTED_BOARD`、`UNSUPPORTED_RISK_STATUS`、`UNSUPPORTED_SYMBOL`、`SUSPENDED`、`INVALID_BUY_LOT`、`INVALID_ODD_LOT_SELL`、`INVALID_PRICE_TICK`、`PRICE_OUT_OF_LIMIT`、`INSUFFICIENT_CASH`、`INSUFFICIENT_SELLABLE`、`INVALID_POSITION`。应读取 `code`，不要解析中文提示文案。

## 趋势信号

```js
import { generateTrendSignal } from './strategyEngine.js'

const bars = Array.from({ length: 25 }, (_, index) => ({
  // 仅作 API 演示；真实序列必须来自交易日历及一致复权口径的已完成日线。
  date: new Date(Date.UTC(2026, 10, index + 1)).toISOString().slice(0, 10),
  close: 10 + index * 0.1,
}))
const signal = generateTrendSignal(bars, { asOf: '2026-11-25' })
// signal.signal: 'buy'; 只说明规则成立，不说明一定赚钱。
console.log(signal.reasons, signal.indicators, signal.checks)

const heldSignal = generateTrendSignal(bars, {
  asOf: '2026-11-25',
  position: { quantity: 100, averageCost: 10, peakPrice: 12.4 },
})
// 'hold'：已有持仓，不重复发出加仓信号。
```

返回字段：`{ signal: 'buy'|'sell'|'hold', reasons: string[], indicators, checks, asOf, executionTiming: 'next-session', warnings: string[] }`。`checks` 给出条件代码、布尔结果、实际值与阈值；止损检查的 `passed: true` 表示已触发退出条件，不表示风险消失。信号不计算股数、仓位或账户收益。

| 策略参数 | 默认值 | 说明 |
| --- | ---: | --- |
| `shortPeriod` / `longPeriod` | `5` / `20` | 简单收盘均线周期；短周期必须小于长周期 |
| `breakoutPeriod` | `20` | 当日前 N 根收盘高点，**不含当日** |
| `volatilityPeriod` | `20` | 简单收益率样本标准差周期，至少 2 |
| `annualizationFactor` | `252` | 年化因子，不是自动识别的交易日数量 |
| `maxAnnualizedVolatility` | `.6` | 入场波动率上限；退出不被此门槛拦截 |
| `minMomentumPct` | `0` | 最近 `shortPeriod` 期涨幅的严格下限 |
| `breakoutBufferPct` | `0` | 突破前高所需额外比例 |
| `exitBufferPct` | `0` | 收盘跌破长均线的额外比例 |
| `stopLossPct` | `.08` | 相对持仓成本保护线 |
| `trailingStopPct` | `.10` | 相对入场后最高价的回撤保护线 |
| `requireBreakout` | `true` | 是否必须突破前收盘高点 |

策略流程：

- 空仓入场：收盘 > 短均线 > 长均线、长均线上行、动量达标、波动率达标，以及默认要求突破前高，全部成立才 `buy`。
- 已持仓：成本止损或移动止损优先输出 `sell`；否则短均线低于长均线且收盘跌破退出阈值时 `sell`；其余 `hold`。不做空，不重复加仓。
- 默认至少 21 根已完成日线；不足时 `hold`，但已有仓位的明确保护止损不因热身不足而失效。
- 只读取 `date <= context.asOf` 的收盘，未指定 `asOf` 时由调用方承诺输入全为已完成日线；严格要求日期升序、不重复，不排序、不补缺。趋势与波动率周期按观测数量而非自然日计算。
- 均线/突破和波动率使用一致口径的 `close`；复权切换、分红送股和长期停牌会影响信号，调用方应先完成处理。
- `peakPrice` 必须由账户维护为**入场以后、截至 asOf 的最高价**，缺失则不启用移动止损，不能传入未来高点或入场前历史峰值；`averageCost` 缺失则不启用成本止损，返回明确警告。
- 收盘信号仅可用于**下一交易时段**的模拟候选，不能同收盘生成同收盘成交；执行还需验证现金、T+1、整手、停牌、涨跌停及限价，存在跳空/封板导致无法退出的风险。

## 自测

在项目根目录 `E:\模拟` 直接运行（无需安装测试框架）：

```powershell
node --test
# 仅验收本次新增测试：
node --test tests/tradingRules.test.js tests/strategyEngine.test.js
```

测试覆盖：批次 T+1 与冻结、换日解锁、未知/未来批次拒绝、整数手/零股、板块与 ST 拒绝、涨跌停四舍五入和低价边界、双向费用和最低佣金、滑点方向、限价和现金上限检查、上涨/下降/横盘信号、保护退出、波动率过滤、热身、`asOf` 未来数据隔离、重复/乱序输入拒绝、冻结输入纯函数检查。合成数据仅用于确定性验证，不是行情或历史收益证据。
