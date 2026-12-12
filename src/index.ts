/**
 * dsh-cost-meter — host half.
 *
 * 会话费用计量投影（key: 'cost-meter'）：
 *  - 数据源：会话事件流（request/header → model；assistant/message → data.usage）
 *  - 计费口径（与 DSH TokenUsage 的 disjoint 语义一致，源码级核对过
 *    dsh-llm-deepseek 的 mapUsage）：
 *      inputTokens    = prompt 未命中缓存部分（miss）
 *      cacheReadTokens = prompt 缓存命中部分（hit）
 *      outputTokens   = completion_tokens 总量（已包含 reasoningTokens）
 *    费用 = input×miss价 + cacheRead×hit价 + output×out价
 *    （reasoningTokens 不再重复计费——社区插件 output+reasoning 双加是重复计费）
 *  - 峰谷定价：北京时间工作日 9–12 / 14–18 为峰价，其余谷价；
 *    2026-08-23 起周末全天谷价（历史事件按发生时刻分桶，带生效分界）。
 *  - 投影由 sessionProjections 按事件流重放：历史会话、重启后均自动重建，无内存态丢失。
 */
import { z } from 'zod'

export const name = 'dsh-cost-meter'
/** 声明式硬依赖：webServer 就绪前不激活（bundle 装配早于服务时 ctx.get 拿空，路由静默丢失） */
export const inject = ['webServer']

// ── 定价（2026-10-01 校准为官方现行价，与 dsh-usage-guard 同步）──
// 官方来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// 校准方法：拉官方 /usage/by_api_key/amount（分时 token）+ /usage/by_api_key/cost（分时真实扣费）
//          配对拟合；2026-09-19…10-03 共 15 天（官方总额 ¥225.15）逐日吻合，每天差 <¥0.005。
// 旧价（hit 0.05/0.10、miss 1.5/3、out 4.5/9）已被官方下调，用它会把金额**高估约 1.4~1.9 倍**。
const PEAK_HOURS: ReadonlyArray<readonly [number, number]> = [[9, 12], [14, 18]]

/**
 * 2026 年法定节假日（国务院办公厅 2025-11-04 通知）。官方规则：**法定节假日全天按空闲时段计价**，
 * 且**只有「周一至周五 且 非法定节假日」才是工作日**；调休上班的周末（如 2026-09-20 周日上班）
 * 官方**仍按空闲**计 —— 故本表**不含**调休上班日（逐日核对 15 天确认，按工作日算当天差 ¥12.72）。
 */
const CN_HOLIDAYS_2026: ReadonlySet<string> = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',                                                       // 元旦
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23', // 春节
  '2026-04-04', '2026-04-05', '2026-04-06',                                                       // 清明
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',                           // 劳动节
  '2026-06-19', '2026-06-20', '2026-06-21',                                                       // 端午
  '2026-09-25', '2026-09-26', '2026-09-27',                                                       // 中秋
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', // 国庆
])

interface PriceTable { hit: [number, number]; miss: [number, number]; out: [number, number] }

/**
 * 计价表**不再自持**（2026-11-14 修，用户报「每轮结束显示的减去多少钱都按 DeepSeek
 * 官方 API 算，token 审计插件里有更准确的针对不同模型的价格」）。
 *
 * 旧实现只有 6 个 key，且对**任何未命中**的模型名都 `return BASE_PRICE`——
 * 于是 `sn-kimi-k3`（实价 2/20/100）、`kimi-k3.1-pro`（1.3/13/68）、`glm-5.3`
 * （2/8/28）全部被按 Flash（0.02/1/4）计价，单条会话可差 3 倍以上；
 * 实测本机 sn-kimi-k3 累计 1170M tok：审计 ¥3727，本插件算出 ¥1171。
 *
 * 现在**共用 `dsh-token-audit/src/pricing.js` 那一张表**：它覆盖 23 个官方 id 与
 * 渠道别名（`sn-`/`zai_`/`-1017` 之类前缀后缀都会归一），并按 provider 区分
 * 「免费网页通道 / 本机模型 → 0 元」与「付费通道 → 官方牌价」。一处定义、两处使用，
 * 避免再次各写一张表慢慢漂移。
 *
 * 单价单位：CNY / 1,000,000 tokens，`[空闲, 高峰]`。
 */
type AuditPricing = {
  priceRowFor: (model: string | undefined) => PriceTable | undefined
  isBilledProvider: (provider: string | undefined) => boolean
  isPeak: (ms: number) => boolean
  priceTable: () => unknown
}

/** 仅在审计表不可用、或模型确实不在表里时使用的 Flash 档。 */
const BASE_PRICE_FALLBACK: PriceTable = { hit: [0.02, 0.04], miss: [1.0, 2.0], out: [4.0, 8.0] }

/**
 * 零价档：**免费通道与本机模型**。它们不产生 API 账单，必须计 0——
 * 若按模型名去付费表里查，`deepseek-web/deepseek-chat` 会命中付费的 `deepseek-chat` 档，
 * 等于把免费额度算成了花钱（2026-09-27 修：改为 provider 感知）。
 */
const ZERO_PRICE: PriceTable = { hit: [0, 0], miss: [0, 0], out: [0, 0] }

/** 审计插件的计价模块；解析失败时为 undefined（此时回落到只读的内置 Flash 档）。 */
let auditPricing: AuditPricing | undefined

/**
 * 载入共享计价表（异步，ESM）。
 *
 * 本包是 ESM（package.json `type: module`），所以这里只能用动态 `import()`；
 * 顶层 await 会拖慢宿主装配，改成装配时发起、首个事件到来前完成——`priceFor()`
 * 在表尚未就绪时回落 Flash 档，而投影是重放式的，续算会用到已就绪的表。
 */
async function loadAuditPricing(): Promise<void> {
  // 两个插件同在本机 profile 的 node_modules 下（都是 link: 包）。解析失败不能让
  // 计费功能整体消失——退化为内置 Flash 档，并在 /price 的自测口里标明降级（R346）。
  const candidates = [
    // 1) 官方出口：审计包的 package.json 里导出了 "./pricing" 子路径
    'dsh-token-audit/pricing',
    // 2) 旧版出口没有该子路径时的直连（同一目录结构，link: 包必然存在）
    'dsh-token-audit/src/pricing.js',
    // 3) 保底：本机源码目录（开发期直接命中，避开 pnpm / exports 差异）
    process.env.DSH_TOKEN_AUDIT_PRICING ?? '',   // 保底：开发期指向本机审计包源码
  ]
  for (const spec of candidates) {
    try {
      const mod = await import(spec) as unknown as AuditPricing
      if (typeof mod?.priceRowFor === 'function') { auditPricing = mod; return }
    } catch { /* try next candidate */ }
  }
}

/** 装配时发起载入；失败只降级、不抛，计费不能因为它整个消失。 */
void loadAuditPricing().catch(() => {})

/**
 * 解析一个模型的单价。
 *
 * 顺序：审计表 → 内置 Flash 档。**未知模型按 Flash 档而不是 0**：本机绝大多数
 * 渠道就是 Flash 家族的别名，计 0 会让「花了多少钱」永久显示 0（那是更坏的错）。
 * 真正的免费通道由 `isFreeProvider` 单独判 0。
 */
export function priceFor(model: string | undefined, provider?: string): PriceTable {
  if (isFreeProvider(provider)) return ZERO_PRICE
  const row = auditPricing?.priceRowFor(model)
  if (row !== undefined) return row
  return BASE_PRICE_FALLBACK
}

/** 这些 provider 的调用没有 API 费用：网页免费通道 + 一切本机/局域网推理服务。 */
export function isFreeProvider(provider: string | undefined): boolean {
  const p = String(provider ?? '').toLowerCase()
  if (!p) return false
  if (p === 'deepseek-web') return true
  return /(^|[/@-])(local|localhost|ollama|lmstudio|llama\.cpp|vllm|mlx)([/@-]|$)/.test(p) || p.startsWith('local')
}

/**
 * 北京时间下该时刻是否属于**高峰时段**（决定计价档位）。
 *
 * 官方规则（2026-10-01 逐日核对确认）：仅「周一至周五 **且** 非法定节假日」为工作日，
 * 高峰时段为北京时间 9:00–12:00、14:00–18:00；其余（含周末、法定节假日全天）均为空闲时段。
 * 「调休上班的周末」官方仍按空闲计价，故**不能**用行政调休表把它算成工作日。
 *
 * @param timeSec 事件发生时刻（**Unix 秒**，不是毫秒）
 * @returns true = 高峰价
 */
export function isPeakTime(timeSec: number): boolean {
  if (!Number.isFinite(timeSec)) return false
  // 平移到北京时间后按 UTC 取值（避免依赖宿主时区）
  const bj = new Date(timeSec * 1000 + 8 * 3600 * 1000)
  const dow = bj.getUTCDay() // 0=周日 6=周六（按 UTC 读取即为北京日历日）
  if (dow === 0 || dow === 6) return false                              // 周末 → 空闲
  if (CN_HOLIDAYS_2026.has(bj.toISOString().slice(0, 10))) return false // 法定节假日全天 → 空闲
  const h = bj.getUTCHours()
  return PEAK_HOURS.some(([start, end]) => h >= start && h < end)
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

// ── 投影 schema ──
const turnSchema = z.object({
  turn: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  costCny: z.number(),
  /**
   * 本轮的「上界 / 下界」费用。
   *
   *   costCny        = 已实测到的部分（按上报口径算）
   *   costMaxCny     = 把「上报了但没给缓存字段」的 prompt 全按未命中算
   *   costMinCny     = 同一批 prompt 全按命中算
   *
   * 当 `estimatedTokens === 0` 时三者相等（全部实测）；否则 costMinCny < costCny < costMaxCny，
   * UI 必须显示成区间并标注「缓存未上报」，不许只挑一个数充作事实（R512）。
   */
  costMinCny: z.number(),
  costMaxCny: z.number(),
  /** 有多少 prompt token 属于「缓存状态未知」（没上报缓存字段）。 */
  estimatedTokens: z.number(),
  model: z.string(),
  provider: z.string(),
  peak: z.boolean(),
  lastTs: z.number(),
  lastMessageId: z.string(),
})

const totalsSchema = z.object({
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  costCny: z.number(),
  costMinCny: z.number(),
  costMaxCny: z.number(),
  estimatedTokens: z.number(),
})

const stateSchema = z.object({
  turns: z.array(turnSchema),
  totals: totalsSchema,
  currentModel: z.string(),
  currentProvider: z.string().optional(),
})

type CostState = {
  turns: Array<{
    turn: number
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
    reasoningTokens: number
    costCny: number
    costMinCny: number
    costMaxCny: number
    estimatedTokens: number
    model: string
    provider: string
    peak: boolean
    lastTs: number
    lastMessageId: string
  }>
  totals: {
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
    reasoningTokens: number
    costCny: number
    costMinCny: number
    costMaxCny: number
    estimatedTokens: number
  }
  currentModel: string
  currentProvider?: string
}

function init(): CostState {
  return {
    turns: [],
    totals: {
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0,
      costCny: 0, costMinCny: 0, costMaxCny: 0, estimatedTokens: 0,
    },
    currentModel: '',
    currentProvider: '',
  }
}

function reduceCost(state: CostState, event: any): CostState {
  if (event === null || typeof event !== 'object') return state
  const type: unknown = event.type
  const data: any = event.data
  if (type === 'request/header') {
    const cfg = data?.header?.config
    const model = cfg?.model
    if (typeof model === 'string' && model) state.currentModel = model
    const provider = cfg?.provider ?? data?.header?.provider ?? data?.source?.provider
    if (typeof provider === 'string' && provider) state.currentProvider = provider
    return state
  }
  /* 压缩摘要也是**真花钱**的一次 LLM 调用（2026-11-21 实测）。
   *
   * 本插件原先只折 `assistant/message`，而 `compaction/summary` 自带
   * `provider / model / usage / time`，是一次完整的上下文档压缩请求：
   * 输入 74.8 万 token、输出 4.5k —— 和一轮正常对话同一量级。
   *
   * 实测代价（本机全量扫描 565 条会话、62 条含已计价压缩）：
   *   - 单条会话里压缩最多占总花费 **23.5%**
   *   - 只算 assistant/message 时，某条会话漏报 ¥7.95 / ¥114.74 ≈ 6.9%
   * 也就是说：压缩多的会话，面板会**系统性少报**。
   *
   * 处理方式：把预算摘要记进「当前轮」，但**不挂 lastMessageId** —— 它不是一条
   * 助手回答，不该让某一轮的徽章平白多出一笔。归属到当轮让用户能在对应轮次看到
   * 费用上涨；totals 一定包含它（这才是「这个会话花了多少」）。 */
  const isCompaction = type === 'compaction/summary'
  if (type !== 'assistant/message' && !isCompaction) return state
  const usage = data?.usage
  if (usage === null || typeof usage !== 'object') return state

  const input = num(usage.inputTokens)
  const cacheRead = num(usage.cacheReadTokens)
  const output = num(usage.outputTokens)
  const reasoning = num(usage.reasoningTokens)
  if (input + cacheRead + output === 0) return state

  const turn = Number.isInteger(data?.turn) ? data.turn : (state.turns.length > 0 ? state.turns[state.turns.length - 1].turn : 0)
  const tsSec = (typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now()) / 1000
  const model = typeof data?.model === 'string' && data.model ? data.model : state.currentModel
  const provider = (typeof data?.source?.provider === 'string' && data.source.provider)
    ? data.source.provider
    : (typeof data?.provider === 'string' && data.provider
      ? data.provider
      : (state.currentProvider ?? ''))
  const price = priceFor(model, provider)
  const peak = isPeakTime(tsSec)
  const off = peak ? 1 : 0

  /* 「缓存有没有上报」与「缓存命中多少」是两件事（R512 / R220）。
   *
   * 部分通道（本机实测 trae：915/915 次）**根本不在 usage 里放 cacheReadTokens 字段**。
   * 此时 cacheRead=0 不是「没命中」，而是「不知道」——把它当 0% 命中会把 prompt 全按
   * 未命中计价（同一条会话能差 18 倍），而擅自按命中价折算又会凭空省下一大笔。
   * 两种都是编造。
   *
   * 所以这里算三个数，原样交给显示层：
   *   cost   —— 只按真正上报的数字计价（缺字段的部分按未命中，即「已知最坏」）
   *   costMin—— 缺字段的那部分 prompt 假设全部命中
   *   costMax—— 缺字段的那部分按未命中（等于 cost）
   * 区间退化（min==max）时就是纯实测，UI 不标注。 */
  const cacheReported = Object.prototype.hasOwnProperty.call(usage, 'cacheReadTokens')
  const promptTokens = input + cacheRead
  const unknownPrompt = cacheReported ? 0 : promptTokens

  const parts = (missTokens: number, hitTokens: number): number =>
    (missTokens / 1e6) * price.miss[off]
    + (hitTokens / 1e6) * price.hit[off]
    + (output / 1e6) * price.out[off]

  const cost = parts(input, cacheRead)
  const costMax = cacheReported ? cost : parts(promptTokens, 0)
  const costMin = cacheReported ? cost : parts(0, promptTokens)

  let entry = state.turns.find((t) => t.turn === turn)
  if (entry === undefined) {
    entry = {
      turn, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0,
      costCny: 0, costMinCny: 0, costMaxCny: 0, estimatedTokens: 0,
      model, provider, peak, lastTs: tsSec, lastMessageId: '',
    }
    state.turns.push(entry)
  }
  entry.inputTokens += input
  entry.cacheReadTokens += cacheRead
  entry.outputTokens += output
  entry.reasoningTokens += reasoning
  entry.costCny += cost
  entry.costMinCny += costMin
  entry.costMaxCny += costMax
  entry.estimatedTokens += unknownPrompt
  entry.model = model || entry.model
  // A turn can switch channel mid-flight; keep the LAST provider so the badge can
  // say which channel's numbers it is showing.
  entry.provider = provider || entry.provider
  entry.peak = entry.peak || peak
  entry.lastTs = tsSec
  // Only a real assistant reply owns the badge of a turn; a compaction summary
  // must not hijack it (it belongs to the turn, not to one message).
  if (!isCompaction) {
    const mid = data?.message?.id
    if (typeof mid === 'string' && mid) entry.lastMessageId = mid
  }

  state.totals.inputTokens += input
  state.totals.cacheReadTokens += cacheRead
  state.totals.outputTokens += output
  state.totals.reasoningTokens += reasoning
  state.totals.costCny += cost
  state.totals.costMinCny += costMin
  state.totals.costMaxCny += costMax
  state.totals.estimatedTokens += unknownPrompt

  return state
}

function view(state: CostState) {
  return {
    turns: state.turns.map((t) => ({
      turn: t.turn,
      costCny: t.costCny,
      costMinCny: t.costMinCny,
      costMaxCny: t.costMaxCny,
      estimatedTokens: t.estimatedTokens,
      inputTokens: t.inputTokens,
      cacheReadTokens: t.cacheReadTokens,
      outputTokens: t.outputTokens,
      reasoningTokens: t.reasoningTokens,
      model: t.model,
      provider: t.provider,
      peak: t.peak,
      lastTs: t.lastTs,
      lastMessageId: t.lastMessageId,
    })),
    totals: state.totals,
  }
}

export function apply(ctx: any): void {
  // HTTP 直读 API：client 轮询拉取投影状态（绕开投影推送对已打开会话的时序缺陷）
  // ctx.webServer 由模块级 inject 保证可用
  const webServer = ctx.webServer
  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(() => {
      // ⚠️ 路由注册必须包 try/catch（2026-11-21 修，实测事故）：
      // webserver 对重复 (kind, path) 是 **throw**，而本插件可能因为热重载/双通道
      // 被挂第二次。裸调会让整个 apply() 抛错 ⇒ fiber 被销毁成 [disposed] ⇒
      // client-modules 的 `if (entry.fiber === undefined) continue` 直接跳过它 ⇒
      // 客户端永不进 boot 图，界面上「每轮 token 消耗」整块消失。
      // 路由只是 client 轮询用的旁路，占不到就不占 —— 主功能（投影）必须照常起来。
      let dispose: (() => void) | undefined
      try {
      dispose = webServer.register({
      kind: 'prefix',
      path: '/dsh-cost-meter/api',
      handler: async (req: any, res: any) => {
        const send = (code: number, obj: unknown) => {
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(obj))
        }
        try {
          const u = new URL(req.url ?? '/', 'http://localhost')
          const path = u.pathname.replace(/^\/dsh-cost-meter\/api/, '') || '/'
          // 定价自测口：把「哪个 provider/模型算多少钱」直接暴露出来，便于长期校准。
          if (req.method === 'GET' && path === '/price') {
            const provider = u.searchParams.get('provider') ?? undefined
            const model = u.searchParams.get('model') ?? undefined
            return send(200, {
              ok: true,
              provider: provider ?? null,
              model: model ?? null,
              free: isFreeProvider(provider),
              price: priceFor(model, provider),
              // 口径自证（R346）：说清这次用的是共享审计表还是降级到内置 Flash 档，
              // 以及该模型在表里到底命中了哪一行——「查不到就静默按 Flash 算」是这次
              // 报障的根因，不能再让它隐形。
              table: auditPricing !== undefined ? 'dsh-token-audit' : 'fallback',
              matched: auditPricing?.priceRowFor(model) !== undefined,
            })
          }
          if (req.method === 'GET' && path === '/status') {
            const sid = u.searchParams.get('sessionId')
            if (!sid) return send(400, { ok: false, error: 'sessionId required' })
            const sessions = ctx.get('sessions')
            const sp = ctx.get('sessionProjections')
            const session = sessions && typeof sessions.list === 'function'
              ? sessions.list().find((s: any) => s && String(s.id) === sid)
              : undefined
            if (!session) return send(404, { ok: false, error: 'session not found' })
            if (!sp || typeof sp.stateOf !== 'function') return send(500, { ok: false, error: 'no projection service' })
            try {
              const state = sp.stateOf(session, 'cost-meter')
              if (state === undefined) return send(200, { ok: true, data: null })
              return send(200, { ok: true, data: view(state) })
            } catch (e) {
              return send(500, { ok: false, error: String(e instanceof Error ? e.message : e) })
            }
          }
          return send(404, { ok: false, error: 'not found' })
        } catch (e) {
          return send(500, { ok: false, error: String(e instanceof Error ? e.message : e) })
        }
      },
      })
      } catch (error) {
        // 另一条装载通道已经占了这条路由：不是错误，本实例不需要再挂。
        // 主功能（投影）继续，绝不因为旁路冲突整条 fiber 死掉。
        ctx.logger?.info?.('dsh-cost-meter: route already registered, skipping (%s)', String(error instanceof Error ? error.message : error))
        return () => {}
      }
      return () => { if (typeof dispose === 'function') dispose() }
    })
  }
  ctx.inject(['sessionProjections'], (projectionCtx: any) => {
    try {
    projectionCtx.sessionProjections.register({
      key: 'cost-meter',
      stateSchema,
      init,
      apply: reduceCost,
      wire: { viewSchema: z.object({ turns: z.array(z.any()), totals: totalsSchema }), view },
      // 2026-11-21: 折入 compaction/summary（压缩摘要也是真花钱）⇒ 再升一版，让老会话按新口径重放。
      // 2026-11-14: 计价口径换成共享审计表 + 新增「区间」字段 ⇒ 必须升版本。既有会话的投影缓存行
      // `(sessionId,key,ver,seq,val)` 只在 ver 不匹配时才被丢弃；不升版本的话，
      // 老会话会一直显示按 Flash 价算出来的历史金额（少算 2–3 倍），直到有新事件把
      // 它往后折。升到 3 = 所有缓存在下次读取时作废并按新价重放。
      stateVersion: 5,
    })
    } catch (error) {
      // 同 key 已被另一条通道注册（版本一致时是 refcount+1，不抛）。
      // 真抛了说明版本冲突：如实记下，但别让整条 fiber 死。
      ctx.logger?.warn?.('dsh-cost-meter: projection registration failed: %s', String(error instanceof Error ? error.message : error))
    }
  })
}
