# 实时/延迟行情 MVP：本机 Adapter 接口

> **UI 可直接使用的正式签名**：
>
> ```js
> import { fetchQuotes } from '../src/domain/quoteClient.js'
>
> const result = await fetchQuotes(['000001', '600519'], {
>   baseUrl: 'http://127.0.0.1:8765',
>   signal,
>   timeoutMs: 12000,
> })
> // { ok, source, fetchedAt, quotes: [normalizedQuote], error? }
> ```
>
> `fetchQuotes` 只访问本机 adapter，不在浏览器直接访问腾讯、新浪或东方财富；单次请求失败后直接返回结构化错误，不自动重试。

## 1. Adapter 响应契约

默认请求：

```text
GET http://127.0.0.1:8765/quote?codes=000001,600519
```

成功（以下价格、时间均为**接口示例 fixture，不是实际获取行情**）：

```json
{
  "ok": true,
  "source": "tencent-qt",
  "fetchedAt": "2026-12-17T02:00:00.000Z",
  "quotes": {
    "000001": {
      "code": "000001",
      "name": "平安银行",
      "timestamp": "2026-12-17T10:00:00+08:00",
      "rawTimestamp": "20261217100000",
      "price": 10.5,
      "prevClose": 10,
      "open": 10.1,
      "high": 10.6,
      "low": 9.9,
      "change": 0.5,
      "changePct": 5,
      "volume": 123400,
      "amount": 888000,
      "ageMs": 0,
      "stale": false
    }
  }
}
```

失败：

```json
{
  "ok": false,
  "source": "tencent-qt",
  "fetchedAt": "2026-12-17T02:00:00.000Z",
  "error": "Tencent quote HTTP 502"
}
```

`quoteClient` 会把失败统一为：

```js
{
  ok: false,
  source: 'tencent-qt',
  fetchedAt: 'UTC ISO string or null',
  quotes: [],
  error: { code: 'TIMEOUT|NETWORK_ERROR|ADAPTER_HTTP_ERROR|...', message: '...' }
}
```

成功时 `quotes` 一定是数组，每项都是 `normalizeQuote` 产出的稳定结构：

```js
{
  timestamp, source, status, price, prevClose, open, high, low,
  change, changePct, volume, amount, code, name, error,
  stale, ageMs, rawTimestamp,
  sessionHint, isTradingWindow
}
```

## 2. 前端归一化规则

- `timestamp` 统一输出带北京时间偏移的 ISO 字符串，例如 `2026-12-17T10:00:00+08:00`。
- 腾讯 A 股原始字段 30 是北京时间 `YYYYMMDDHHmmss`，**不能当成 UTC**。
- 腾讯 A 股原始字段 6 是手，归一化为股：`volume = field6 * 100`。
- 腾讯成交额与当前后端对齐：优先使用原始字段 35 摘要 `价格/数量/成交额` 的第三段（元），缺少该摘要时使用字段 37（万元）乘 `10000`。adapter 返回的 `amount` 已是元，客户端不再乘倍数；字段 36 不是成交额，不做备用。
- 腾讯首字段/`marketStatus` 是交易所标识，不是交易状态；不会写入统一字段 `status`。
- `status` 表示数据质量：`fresh`、`stale`、`error` 或 `unknown`。`staleAgeMs` 默认 `120000`，可在 `normalizeQuote` 选项中覆盖。
- `ageMs` 用调用方传入的 `nowMs` 重算；不传 `nowMs` 时不读取系统时钟，尽量保留 adapter 给出的 `ageMs`。若时间年龄未知，返回 `status: unknown`、`stale: true`，不能标为 fresh。
- `fetchedAt` 是 adapter 的获取时间，不是报价发生时间。缺失/不可解析时返回 `null`，UI 显示“获取时间未知”，不能填成当前时间；本地网络失败记录可带本次失败时间。
- 时间戳严格检查日历、时区及未来时间，默认允许 `60000ms` 时钟偏差（`futureToleranceMs` 可配置）。超出容差返回 `status: error`、`stale: true`、`price: null`，不展示未来价。
- `sessionHint` / `isTradingWindow` 是北京时间的**配置化提示**，默认窗口为 `09:15-11:35`、`13:00-15:05`（含结束分钟），周一至周五；可通过 `tradingWindows` / `tradingWeekdays` 配置。优先根据 `nowMs` 判断提示，未传时才参考报价时间。它不是交易所精确开闭市状态，也不判断停牌、集合竞价撮合结果或节假日。
- 价格和其他非负市场数值会拒绝 `NaN`、无穷值和负数；`change`、`changePct` 可以为负。
- 东方财富离线解析范围仅为单股 `push2` 快照：价格按 `f59` 精度（默认两位），`f47` 手转股，`f48` 元不缩放，`f86` 按 Unix 秒解析；不能套用于字段定义不同的列表接口。
- 规范化函数是纯函数：不联网、不修改输入；原始腾讯/新浪/东方财富解析器仅用于离线转换和测试。

## 3. 当前实际数据边界

主控报告的本次实取发生于 **2026-12-17 北京时间约 09:05 盘前**，返回的是 **2026-12-16 收盘快照**。这只证明该时点的连通和解析，**不是盘中更新频率、延迟或逐笔成交的验证**。本模块新增测试均为离线 fixture / mock，不新增实取证据。

当前网络路径只接本机 Python adapter 的 `tencent-qt` 响应。前端没有直接连接三方网站。新浪、东方财富解析器是保留的最小离线解析能力，**未宣称已接入或已实测成功**。

社区免费行情源通常是公开网页/接口的非正式快照：可能限流、改字段、延迟、缺失、被网络策略阻断或在盘后保持最后报价。它们不是交易所授权实时行情流，也不是券商交易接口；不能据此声称实时、完整、无延迟、可用于实盘成交或保证收益。

本 adapter 仅供本机只读研究和模拟交易显示：

- adapter 不连接券商、不下单、不写金融账本；前端独立模拟调度可按用户授权消费快照并生成假设模拟成交，见下节；
- 不把最后一次报价伪装成当前精确行情，UI 应显示 `source`、`fetchedAt`、`timestamp`、`ageMs`、`stale` 和错误；
- 不要把请求暴露到公网，避免把本机 adapter 当成公共服务；
- 使用免费源时，应遵守相应站点的访问规则、频率限制和展示/再分发条件。

## 4. 推荐 UI 调用方式

```js
const controller = new AbortController()
const snapshot = await fetchQuotes(heldCodes, {
  baseUrl: 'http://127.0.0.1:8765',
  signal: controller.signal,
  timeoutMs: 12000,
})

if (!snapshot.ok) {
  showQuoteError(snapshot.error.code, snapshot.error.message)
} else {
  for (const quote of snapshot.quotes) {
    // quote.status === 'stale' 时显示“数据陈旧”，不要当作实时价。
    // quote.sessionHint 仅显示“时段提示”，不要写成“交易所已开市”。
    renderQuote(quote)
  }
}

// 组件卸载或手动刷新时：
controller.abort()
```

建议刷新按钮加最小间隔/防抖，但不要在 `quoteClient` 内部做重试风暴；如需轮询，由 UI 或调度层以明确周期发起下一次独立调用。

## 5. 推荐本机 adapter 结构

浏览器 → loopback `/quote` → 代码白名单校验/批量上限 → 缓存与上游最小请求间隔 → 腾讯适配器 → 单位/时间校验 → JSON envelope。

- 仅绑定 `127.0.0.1`，CORS 仅允许开发页面的确切 origin，不默认开放公网。
- 服务端负责上游字符集、超时和请求频率，缓存保留真实 `fetchedAt` / `timestamp`，缓存命中不改成“新行情”。
- UI 必须检查每条 `quote.status`；`ok:true` 仅表示 envelope 可解析，不保证每只股票有有效数据。
- 来源不可用时返回错误，不静默切换 synthetic，不借失败重试循环造成上游请求风暴。
- 客户端限制 loopback URL，并使用 `redirect: error`，防止本机端点重定向到三方；这不替代服务端权限与网络安全边界。

## 6. 自测

```powershell
node --test src/domain/quoteNormalizer.test.js
node --test tests/*.test.js src/domain/quoteNormalizer.test.js src/domain/quoteClient.test.js
```

本次不新增第三方网络依赖。当前实现文件为 `tools/quote_adapter.py`、`src/components/LiveQuotes.jsx`、`src/components/LiveQuotes.css`、`src/domain/quoteClient.js` 和 `src/domain/quoteNormalizer.js`；历史回放样式与账本仍保持独立。

## 7. 2026-12-17 主控集成验收与真实网络证据

- 启动：`npm run quotes`（Python 标准库，仅监听 127.0.0.1:8765）；页面执行 `npm run dev`，左侧进入“行情快照”。无需 API Key 或额外 Python 包。
- 安全/请求边界：每次最多 30 只沪深股票；不接受任意上游 URL；CORS 仅允许 localhost/127.0.0.1 的 5173 或 4173；Host 也限制 loopback，避免把本机服务变成任意站点代理。
- 频率：UI 手动最短 10 秒间隔、可选 30 秒前台轮询；后台隐藏、切页、失败时停止。adapter 缓存 10 秒、全局至少 3 秒上游间隔；这些是工程限频假设，不代表来源许可或服务承诺。
- 真实网络：本轮北京时间 09:05—09:08 腾讯返回 2026-12-16 收盘快照；后续主控约 09:12 实取，返回 2026-12-17 09:12:00（平安银行）和 09:11:55（贵州茅台）时间戳，两只成交量均为 0。新时间戳不代表已成交或盘中可用，页面对零量单列“无量快照 / 非成交确认”。
- 新浪：独立探测初次 403，随后以新浪站点 Referer 请求成功，但盘前最新价为 0；未接入运行路径。东方财富连接提前关闭，无有效样本；未接入自动备用。不持续重试或绕过来源拒绝。
- 字符编码：上游用 GB18030 严格解码，页面为 UTF-8；时间字段 30 按北京时间 +08:00；成交量手 ×100，成交额优先 field35 元，备用 field37 万元 ×10000。
- `npm test`：125 项 Node 测试通过；`npm run test:quotes`：27 项 Python 离线契约测试通过；`npm run test:e2e`：6 项浏览器流程通过；`npm run build` 通过。
- 真实 Chrome 页面已成功获取腾讯报价，名称中文正常，无 app 级 pageerror；没有盘中连续可用性、交易所数据授权或真实成交性的保证。盘中采样、长时间稳定性与精确延迟仍待验收。


## 8. 全自动前台模拟消费者（2026-12-17）

行情adapter仍是只读服务。默认“模拟策略”由前端调度：自动取截图9代码的 `/quote` 和 `/history?count=30`；不要求用户提供日线或手动运行。启动/提交均校验新鲜、有量、同日全量报价与21根以上完成历史日线，失败60秒后自动重试，不回退截图/合成数据。观察时段按北京时间工作日09:30–11:30/13:00–15:00近似，非交易日应由报价时间/成交量等进一步阻断；并非交易日历保证。

新增本机历史接口以 `tencent-kline` 返回逐标的 `bars / priceBasis / signalOnly / error`。`qfq-indicator-only` 或 `unadjusted-etf-daily` 仅作指标，绝不作成交价格。历史批量最多4路共享并发、每次socket8秒超时、25秒批次截止，前端自动模式40秒请求总等待。不同标的成功项按北京时间日期/count/code缓存、失败项不缓存，重复批次合并、3秒准入。历史/报价网络I/O不占用公共元数据锁，避免历史超时拖死报价。任何历史标的失败，顶层`ok:false`并保留逐标的错误，前端停止整轮策略。

自动调度以Web Locks序列化跨页签取数与账本提交；写入独立`qinghe.paper-trading.v1`。模拟页面只读同步，估值每秒重算新鲜度，过120秒隐藏。日报区间损益是两个报告时点之差，不声称收盘收益。

运行边界：仅本机页面前台自动；关闭页面不执行，不补离线交易，没有主动聊天推送、开机自启、券商连接或实盘入口。完整功能及回归证据见 `README.md` 第3.4节和 `WORK_LOG.md`。


## 9. 后台模拟消费者取代前台执行（2026-12-19）

当前由`paper_service.mjs`加载`paper_runner.mjs`独占模拟账本。浏览器不执行策略，15秒轮询服务。runner每分钟检查、每行情日最多一次策略；当日报告存在时不再请求行情，并非持续盘中监控。后台先取慢日线再取新鲜快照，提交前复查日期/观察时段/新鲜度，避免历史慢请求使参考报价失效。前端或服务失败时不退回旧前台下单。

行情API仍只读且只收到代码。本机`.paper-runtime`保存完整模拟账户/历史/输入，接管认证控制只在本机8766且需要可信Origin和短期会话token，不能变为公开服务。通过监督器运行后网页关闭仍能执行，但电脑关机/休眠/用户退出期间不执行。详见README3.5及docs/PAPER_RUNNER.md。本轮原浏览器账本已校验接管；未使用快照补造12月18日或19日交易。
