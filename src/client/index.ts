/**
 * dsh-cost-meter — client half.
 * 数据获取：HTTP 轮询 host 直读 API /dsh-cost-meter/api/status?sessionId=...
 * （不依赖 useProjection 推送——解决投影注册晚于会话打开时数据不刷新的时序缺陷；
 *   速度徽章 1 秒轮询，其余 3 秒轮询。）
 * 展示点：
 *   1. 每条回答动作行（assistant-actions）本轮费用（仅每轮最后一条消息显示）
 *   2. 会话标题行（header.utilities）累计费用
 *   3. 输入框上方（input.dock）实时消耗速度 ¥/s · tok/s（6 秒滑窗）
 *
 * ⚠ 口径说明（2026-10-01 补，见 L-2026-10-01-08）：
 *   本插件显示的是**按官方价目表折算的等效费用**，不是平台实际扣费。
 *   本机主车道可走第三方中转平台（codearts / buddy / lobsterai / trae）或网页免费通道，
 *   这些**不扣 DeepSeek 官方余额** ⇒ 面板金额与真实账单**本就不是一回事**。
 *   真实扣费请看 `dsh-usage-guard`（它直读官方 `/usage/by_api_key/cost`）。
 *   所以四处文案都用「估算」而非「费用」，并在 title 里写清口径。
 */
import * as React from 'react'

export const inject = ['slots']

const SEC = 'var(--dsw-alias-label-secondary, #888)'
const WARN = 'var(--dsw-alias-state-warn-primary, #b8860b)'

/**
 * 口径说明后缀 —— 追加到各徽章的 title（悬停可见）。
 * 单独抽出来是为了**四处文案不会各写一遍**（口径只有一处真源）。
 */
const SCOPE_NOTE =
  '口径：按各家**官方牌价**折算的等效估算（价格表与「Token 审计」插件共用同一份），' +
  '非平台实际扣费；Kimi / GLM / MiniMax 等按各自官方单价计，免费网页通道与本机模型计 0。'

interface TurnRec {
  turn: number
  costCny: number
  costMinCny?: number
  costMaxCny?: number
  estimatedTokens?: number
  provider?: string
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  reasoningTokens: number
  model: string
  peak: boolean
  lastTs: number
  lastMessageId: string
}

interface CostView {
  turns: TurnRec[]
  totals: {
    inputTokens: number; cacheReadTokens: number; outputTokens: number; reasoningTokens: number
    costCny: number; costMinCny?: number; costMaxCny?: number; estimatedTokens?: number
  }
}

/**
 * 一份「已算好的钱」在显示层的形态。
 *
 * 有区间（缓存字段缺失）时 `low !== high`，调用方必须显示成区间并加标注；
 * 无区间时 `low === high`，显示单值。见 R512：推算值与实测值不许混成同一个数。
 */
interface Money {
  low: number
  high: number
  /** 属于「缓存未上报」的 prompt token 数；0 = 纯实测。 */
  unknownTokens: number
}

/** 把一轮/一会话的费用归一到可显示的形态。 */
function money(rec: { costCny?: number; costMinCny?: number; costMaxCny?: number; estimatedTokens?: number }): Money {
  const low = Number.isFinite(rec.costMinCny) ? (rec.costMinCny as number) : (rec.costCny ?? 0)
  const high = Number.isFinite(rec.costMaxCny) ? (rec.costMaxCny as number) : (rec.costCny ?? 0)
  return { low, high, unknownTokens: rec.estimatedTokens ?? 0 }
}

const isRange = (m: Money): boolean => m.unknownTokens > 0 && m.high - m.low > 1e-6

/** `~¥ 13.6504` or, when cache was never reported, `~¥ 18.62–341.87`. */
function formatMoney(m: Money): string {
  if (!isRange(m)) return `~¥ ${m.low.toFixed(4)}`
  return `~¥ ${m.low.toFixed(2)}–${m.high.toFixed(2)}`
}

/** Tooltip line that names WHY a range is shown instead of a single number. */
function rangeNote(m: Money): string {
  if (!isRange(m)) return ''
  return `\n⚠️ 该通道未上报缓存字段（${fmtTokens(m.unknownTokens)} prompt token 状态未知），`
    + `故给出区间：下界=按全部命中、上界=按全部未命中。真实值取决于上游是否真的开了 prefix cache。`
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return '0'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k'
  return String(Math.round(n))
}

function shortModel(model: string): string {
  return String(model || '').replace(/^deepseek-/, '').replace(/-vision-exp$/, '-vx') || ''
}

/**
 * 共享的按会话轮询器（2026-10-29，本机新增 —— 修「发消息 / 开会话有时很慢」的前端侧根因）。
 *
 * 旧实现：`useCostView` 在**每个**订阅组件里各开一条 `setInterval(3000)`。本插件往
 * `conversation.chat.assistant-actions` 注册了 TurnCost，而那个槽是**每条回答一份**：
 * 实测会话「主agent」有 5 个成本徽章 + 3 个质量徽章 ⇒ 同一时刻 8 条定时器在打同一批端点；
 * 长会话（`data-chat-flow-kind` 401 条的「书籍下载」）3 秒内能打出几十次重复请求。
 * 浏览器对同一 origin 只有 6 条 HTTP/1.1 连接（页面还常驻 2 条 SSE，实际只剩 4 条），
 * 这些重复请求和 session/list、session/prompt 抢同一条队列 —— 用户看到的就是
 * 「点了发送 / 切会话要等好几秒才动」。
 *
 * 现在：每个 sessionId 只有**一条**轮询链（订阅者引用计数），且
 *   ① 页面不可见时暂停（后台标签页不烧请求）；
 *   ② 只有存在订阅者时才跑；
 *   ③ 同一 sessionId 单飞（上一发没回来就不叠下一发）。
 * 对外语义不变：组件拿到的仍是 `CostView | null`，间隔仍是 3 秒（速度徽章 1 秒）。
 */
type CostListener = (view: CostView | null) => void

interface PollEntry {
  readonly sessionId: string
  /** 当前请求间隔（毫秒）；不同订阅者要求不同间隔时取最小者 */
  intervalMs: number
  readonly listeners: Set<CostListener>
  last: CostView | null
  timer: ReturnType<typeof setTimeout> | null
  inflight: boolean
  /** 连续「数据没变」的次数（用于空闲退避） */
  unchanged: number
  /** 上一次数据的指纹 */
  fingerprint: string
}

const pollEntries = new Map<string, PollEntry>()
let visibilityHooked = false

function hookVisibility(): void {
  if (visibilityHooked || typeof document === 'undefined') return
  visibilityHooked = true
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      for (const entry of pollEntries.values()) stopTimer(entry)
    } else {
      for (const entry of pollEntries.values()) schedule(entry)
    }
  })
}

function stopTimer(entry: PollEntry): void {
  if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
}

function schedule(entry: PollEntry): void {
  stopTimer(entry)
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  if (entry.listeners.size === 0) return
  // 空闲退避：数据连着几次没变（没有新 token、没有新轮次）就放慢到 12 秒；
  // 一变回原速。会话静置时这套徽章没有任何可展示的新信息，没必要 3 秒一问。
  const delay = entry.unchanged > 2 ? Math.max(entry.intervalMs, 12000) : entry.intervalMs
  entry.timer = setTimeout(() => { void fire(entry) }, Math.max(800, delay))
}

async function fire(entry: PollEntry): Promise<void> {
  entry.timer = null
  if (entry.listeners.size === 0) return
  if (entry.inflight) { schedule(entry); return }
  entry.inflight = true
  try {
    const r = await fetch('/dsh-cost-meter/api/status?sessionId=' + encodeURIComponent(entry.sessionId))
    if (r.ok) {
      const d = await r.json()
      if (d && d.ok) {
        const next = (d.data ?? null) as CostView | null
        const fingerprint = next === null ? 'null' : `${next.totals.costCny}|${next.totals.outputTokens}|${next.turns.length}`
        entry.unchanged = fingerprint === entry.fingerprint ? entry.unchanged + 1 : 0
        entry.fingerprint = fingerprint
        entry.last = next
        for (const listener of entry.listeners) listener(next)
      }
    }
  } catch { /* 网络抖动：下一拍自然重试 */ } finally {
    entry.inflight = false
    schedule(entry)
  }
}

function subscribeCost(sessionId: string, intervalMs: number, listener: CostListener): () => void {
  hookVisibility()
  let entry = pollEntries.get(sessionId)
  if (entry === undefined) {
    entry = {
      sessionId, intervalMs, listeners: new Set<CostListener>(), last: null, timer: null, inflight: false,
      unchanged: 0, fingerprint: '',
    }
    pollEntries.set(sessionId, entry)
  }
  entry.intervalMs = Math.min(entry.intervalMs || intervalMs, intervalMs)
  entry.listeners.add(listener)
  listener(entry.last)
  void fire(entry)
  return () => {
    const current = pollEntries.get(sessionId)
    if (current === undefined) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) {
      stopTimer(current)
      pollEntries.delete(sessionId)
    }
  }
}

/** 轮询 host 直读 API（同会话共享一条轮询链，见上方说明） */
function useCostView(sessionId: string | undefined, intervalMs: number): CostView | null {
  const [data, setData] = React.useState<CostView | null>(null)
  React.useEffect(() => {
    if (sessionId === undefined || sessionId === null || sessionId === '') {
      setData(null)
      return
    }
    return subscribeCost(String(sessionId), intervalMs, setData)
  }, [sessionId, intervalMs])
  return data
}

function TurnCost(props: { messageId?: unknown; sessionId?: string }): React.ReactElement | null {
  const view = useCostView(props.sessionId, 3000)
  if (view === null) return null
  const rec = view.turns.find((t) => t.lastMessageId !== '' && t.lastMessageId === props.messageId)
  if (rec === undefined || !Number.isFinite(rec.costCny)) return null
  const tokens = (rec.inputTokens ?? 0) + (rec.cacheReadTokens ?? 0) + (rec.outputTokens ?? 0)
  const m = money(rec)
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex', alignItems: 'center', gap: '10px',
        fontSize: '11px', lineHeight: 1, color: SEC,
        padding: '0 2px', userSelect: 'none',
      },
      title: `本轮估算费用（输入未命中缓存 ${fmtTokens(rec.inputTokens ?? 0)} · 缓存命中 ${fmtTokens(rec.cacheReadTokens ?? 0)} · 输出 ${fmtTokens(rec.outputTokens ?? 0)}，含思考 ${fmtTokens(rec.reasoningTokens ?? 0)}）`
        + rangeNote(m) + `\n${SCOPE_NOTE}`,
    },
    React.createElement('span', { style: { fontWeight: 600 } }, formatMoney(m)),
    // A range must SAY it is a range; a bare interval reads as a precise pair of numbers.
    isRange(m) ? React.createElement('span', { style: { color: WARN } }, '缓存未上报') : null,
    React.createElement('span', null, `${fmtTokens(tokens)} tok`),
    rec.peak ? React.createElement('span', { style: { color: WARN } }, '峰时') : null,
    rec.model ? React.createElement('span', null, shortModel(rec.model)) : null,
  )
}

function TotalBadge(props: { sessionId?: string }): React.ReactElement | null {
  const view = useCostView(props.sessionId, 3000)
  const totals = view?.totals
  if (totals === undefined || !Number.isFinite(totals.costCny) || totals.costCny <= 0) return null
  const tokens = (totals.inputTokens ?? 0) + (totals.cacheReadTokens ?? 0) + (totals.outputTokens ?? 0)
  const m = money(totals)
  return React.createElement(
    'span',
    {
      style: { fontSize: '11.5px', color: SEC, userSelect: 'none', whiteSpace: 'nowrap' },
      title: `本会话估算费用（输入未命中缓存 ${fmtTokens(totals.inputTokens ?? 0)} · 缓存命中 ${fmtTokens(totals.cacheReadTokens ?? 0)} · 输出 ${fmtTokens(totals.outputTokens ?? 0)}，含思考 ${fmtTokens(totals.reasoningTokens ?? 0)}）`
        + rangeNote(m) + `\n${SCOPE_NOTE}`,
    },
    `${formatMoney(m)} · ${fmtTokens(tokens)} tok`,
  )
}

const WINDOW_MS = 6000
const IDLE_HIDE_MS = 3000
const MIN_RATE = 1e-6

interface SpeedSample { t: number; cost: number; tokens: number; unknown: number }

function SpeedBadge(props: { sessionId?: string }): React.ReactElement | null {
  const [samples, setSamples] = React.useState<SpeedSample[]>([])
  const [now, setNow] = React.useState<number>(Date.now())

  React.useEffect(() => {
    if (props.sessionId === undefined || props.sessionId === '') return
    // 复用共享轮询链（1 秒档），不再自建第二条 setInterval
    return subscribeCost(String(props.sessionId), 1000, (view) => {
      if (view === null) return
      const totals = view.totals
      if (!totals) return
      const tokens = (totals.inputTokens ?? 0) + (totals.cacheReadTokens ?? 0) + (totals.outputTokens ?? 0)
      setSamples((prev) => [...prev.slice(-120), { t: Date.now(), cost: totals.costCny, tokens, unknown: totals.estimatedTokens ?? 0 }])
    })
  }, [props.sessionId])

  // 只在「有样本、而且这一轮还在动」时才跑 1 秒 tick —— 空闲时不留定时器
  React.useEffect(() => {
    if (samples.length < 2) return
    const last = samples[samples.length - 1]
    if (Date.now() - last.t > IDLE_HIDE_MS) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [samples])

  if (samples.length < 2) return null
  const last = samples[samples.length - 1]
  if (now - last.t > IDLE_HIDE_MS) return null
  let first: SpeedSample | undefined
  for (const s of samples) {
    if (now - s.t <= WINDOW_MS) { first = s; break }
  }
  if (first === undefined || first === last) return null
  const dtSec = (last.t - first.t) / 1000
  if (dtSec <= 0.2) return null
  const rateCny = (last.cost - first.cost) / dtSec
  const rateTok = (last.tokens - first.tokens) / dtSec
  const unknownNow = (last.unknown ?? 0) > (first.unknown ?? 0)
  if (rateCny < MIN_RATE && rateTok <= 0) return null

  return React.createElement(
    'div',
    {
      style: {
        display: 'flex', alignItems: 'center', gap: '8px',
        fontSize: '11px', color: SEC,
        padding: '1px 6px 0', userSelect: 'none',
      },
      title: '实时消耗速度（6 秒滑窗均值）：费用 ¥/s 与 token/s'
        + (unknownNow ? '\n⚠️ 本窗口内该通道未上报缓存字段，费用为「未命中」口径的上界。' : '')
        + '\n' + SCOPE_NOTE,
    },
    React.createElement('span', { style: { fontWeight: 600 } }, `⚡ ~¥${rateCny.toFixed(4)}/s${unknownNow ? '+' : ''}`),
    React.createElement('span', null, `${fmtTokens(Math.round(rateTok))}/s`),
  )
}

export function apply(ctx: any): void {
  ctx.effect(() => ctx.slots.inject('conversation.chat.assistant-actions', () =>
    ctx.slots.register({ name: "conversation.chat.assistant-actions", id: "dsh-cost-turn", order: 40, label: () => "本轮估算费用" }, TurnCost),
  ), 'dsh-cost-meter: turn cost action')
  ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () =>
    ctx.slots.register({ name: "conversation.composer.dock", id: "dsh-cost-total", order: 60, label: () => "会话估算费用" }, TotalBadge),
  ), 'dsh-cost-meter: composer total')
}
