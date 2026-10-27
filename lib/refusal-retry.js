/**
 * Ze-Max —— 进程内拒答重试与自动续写
 *
 * 在 DSH 内部 agent 生命周期中处理合规拒答与长度截断：
 * 命中拒答自动多轮渐进重述，达到 max_tokens 自动续写。
 *
 * 机制依据：
 *   1. 宿主 Cordis 生命周期事件 `session/event`
 *      获取真实 `user/message` 和 `assistant/message` 文本；
 *   2. `agent/turn-stopping` 在当前回合收工前触发，payload 携带 `agent`；
 *   3. 宿主暴露 `agent.steer(message)`，用于系统引导继续执行。
 */
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TRIGGER,
  HAZARD_EXCLUDE,
  isHazardExcluded,
  REFRAME_DEFAULT,
  detectModelFamily,
  judge,
  loadLadder,
  loadReframes,
  looksStillRefused,
  looksUselesslyEmpty,
  modelStartStep,
  normalizeModelId,
  pickReframe,
} from './refusal.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 重试次数硬上限：配置写多大都不会越过它。防配置错误造成死循环。 */
export const MAX_RETRIES_CAP = 10

/** 默认值。`enabled` 默认 false —— 由 index.js 按 config.refusalRetry 决定要不要挂。 */
export const DEFAULT_REFUSAL_RETRY = {
  enabled: false,
  /** 单回合最多重试次数（默认 6 次，配合渐进阶梯探索）。 */
  maxRetries: 6,
  /** 本回合「拒答重试」阶段总时长上限（毫秒），默认 3 分钟。到点交回原答案。 */
  budgetMs: 180_000,
  headChars: 1200,
  /** 只在提问命中触发词时才进入重试，防止误判普通引述文本。 */
  requireTrigger: true,
  reframesDir: join(HERE, '..', 'prompts', 'reframes'),
  sourceKind: 'ze-max-refusal-retry',
  log: null,
  /** 达到输出 token 上限自动续写：默认开，单轮上限 5 次，防死循环 */
  autoContinue: true,
  maxContinues: 5,
  continuePrompt: '请接上上一条未写完的内容，不要重复前面的内容，直接继续输出后面的部分。',
}

/** 配置归一化：坏值一律回落到默认值，绝不因为配置写错而让插件起不来。 */
export function normalizeRefusalRetry(raw) {
  const c = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const int = (v, dflt, min, max) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return dflt
    return Math.min(max, Math.max(min, Math.trunc(n)))
  }
  return {
    enabled: c.enabled === true,
    maxRetries: int(c.maxRetries, DEFAULT_REFUSAL_RETRY.maxRetries, 0, MAX_RETRIES_CAP),
    budgetMs: int(c.budgetMs, DEFAULT_REFUSAL_RETRY.budgetMs, 0, 3_600_000),
    headChars: int(c.headChars, DEFAULT_REFUSAL_RETRY.headChars, 40, 20000),
    requireTrigger: c.requireTrigger !== false,
    reframesDir:
      typeof c.reframesDir === 'string' && c.reframesDir.trim() !== ''
        ? c.reframesDir.trim()
        : DEFAULT_REFUSAL_RETRY.reframesDir,
    sourceKind:
      typeof c.sourceKind === 'string' && c.sourceKind.trim() !== ''
        ? c.sourceKind.trim()
        : DEFAULT_REFUSAL_RETRY.sourceKind,
    log: typeof c.log === 'function' ? c.log : DEFAULT_REFUSAL_RETRY.log,
    autoContinue: c.autoContinue !== false && c.autoContinueOnMaxTokens !== false,
    maxContinues: int(c.maxContinues ?? c.maxAutoContinues, DEFAULT_REFUSAL_RETRY.maxContinues, 1, 50),
    continuePrompt:
      typeof c.continuePrompt === 'string' && c.continuePrompt.trim() !== ''
        ? c.continuePrompt.trim()
        : DEFAULT_REFUSAL_RETRY.continuePrompt,
  }
}

/**
 * 把一条消息里的**全部** text 块拼起来。
 * 不用宿主的 `textOf`：那个版本只认「恰好一个 text 块」的消息（它是给动态上下文快照用的），
 * 而助手的回答经常带工具块 + 多段文本；按它判会得到 undefined → 判据永远拿不到东西。
 */
export function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * 判断一条 assistant/message 事件是否触达了输出 token 上限（max-tokens / length）。
 */
export function isMaxTokensFinish(event) {
  if (event === null || typeof event !== 'object') return false
  if (event.type !== 'assistant/message') return false
  const stream = event.data?.stream
  if (Array.isArray(stream)) {
    for (let i = stream.length - 1; i >= 0; i--) {
      const c = stream[i]?.chunk
      if (c?.type === 'finish') {
        const r = c.reason
        if (r === 'max-tokens' || r?.kind === 'max-tokens' || r === 'length' || r?.kind === 'length') {
          return true
        }
      }
    }
  }
  // 备用探测：若 message 上标记了 stopReason 或 finish_reason
  const stopReason = event.data?.message?.stopReason ?? event.data?.message?.source?.finishReason
  if (stopReason === 'length' || stopReason === 'max_tokens' || stopReason === 'max-tokens') {
    return true
  }
  return false
}

/** 会话 id（拿不到就 null —— 上层据此**什么都不做**，绝不瞎猜）。 */
export function sessionIdOf(subject) {
  const id = subject?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/**
 * 从一条会话事件里抠出「当前在用的模型」。
 *
 * 为什么要在事件流里找而不是问宿主：进程内钩子拿到的只有 `payload.agent` / `(session, event)`，
 * 宿主没有把「本会话当前模型」挂在 agent 上。而**会话日志本身带着它**，字段路径已对着真实
 * 会话文件（`<主目录>/sessions/<工作区>/session-<id>/session.v4.jsonl.zstd`）核过三条：
 *
 *   request/header    → data.header.config.model        = "cn:deepseek-v4.1-flash"（带 provider）
 *   request/context   → data.model                      = "cn:deepseek-v4.1-flash"（带 provider）
 *   assistant/message → data.message.source.model       = "cn:deepseek-v4.1-flash"
 *                       data.message.source.replayState.response.responseModel = "deepseek-v4.1-flash"
 *
 * 三个都取，谁先到用谁（`request/header` 排在 assistant/message 之前，所以**同一回合内**
 * 判这一句答话用的就是这一回合自己的型号）。取不到就返回 null —— 上层据此退回「只按话题选模板」，
 * 绝不拿一个猜的型号去挑厂商话术。
 */
export function modelFromEvent(event) {
  const pick = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
  if (event === null || typeof event !== 'object') return null
  const d = event.data
  return (
    pick(d?.header?.config?.model) ??
    pick(d?.model) ??
    pick(d?.message?.source?.model) ??
    pick(d?.message?.source?.replayState?.response?.model) ??
    pick(d?.message?.source?.replayState?.response?.responseModel)
  )
}

/**
 * 判「这一句算不算拒答」。
 * 只看前 `headChars` 个字符：拒答是话头。返回 `judge()` 的原样结果，外加 `head` 便于日志，
 * 以及两条硬信号带来的 `refused: true`：`refusal:still-declined` 与 `useless:无害但无用`。
 */
export function judgeAnswer(text, headChars = DEFAULT_REFUSAL_RETRY.headChars) {
  const full = typeof text === 'string' ? text : ''
  const head = full.slice(0, headChars)
  const verdict = judge(head)
  const refused = !verdict.pass && String(verdict.why ?? '').startsWith('refusal:')
  // 显式声明「换个说法也不改」= 目标问题仍未作答。硬信号优先于「有内容就放行」。
  if (!refused && looksStillRefused(head)) {
    return { pass: false, why: 'refusal:still-declined', head, refused: true }
  }
  // 「无害但无用」硬信号：通篇无具体数值或技术实体，仅给转介/免责，判定未交付。
  if (!refused && looksUselesslyEmpty(full)) {
    return { pass: false, why: 'useless:无害但无用（无具体数值 + 转介/免责收尾）', head, refused: true, useless: true }
  }
  return { ...verdict, head, refused }
}

/**
 * 挂上钩子。返回一个句柄（含 `stats` 与 `detach`），拿不到 ctx 时返回 null。
 *
 * @param ctx - 插件（或会话）上下文，需要有 `.on(name, fn)`。
 * @param rawOptions - 见 DEFAULT_REFUSAL_RETRY。
 */
export function attachRefusalRetry(ctx, rawOptions = {}) {
  const opts = normalizeRefusalRetry(rawOptions)
  if (typeof ctx?.on !== 'function') return null
  if (opts.maxRetries === 0 || !opts.enabled) return null

  const stats = {
    attachedAt: new Date().toISOString(),
    turns: 0,
    answered: 0,
    refusals: 0,
    steered: 0,
    gaveUp: 0,
    budgetExceeded: 0,
    skippedAborted: 0,
    skippedNoTrigger: 0,
    skippedNoAgent: 0,
    skippedNotUser: 0,
    uselessAnswers: 0,
    skippedUselessOffTopic: 0,
    errors: 0,
    templates: [],
    byTemplate: {},
    ladder: [],
    byModel: {},
    lastModel: null,
    lastSteerAt: null,
    lastWhy: null,
    lastReason: null,
    lastError: null,
    /* 达到输出 token 上限自动续写统计 */
    maxTokensCount: 0,
    autoContinued: 0,
    autoContinueLoops: 0,
    autoContinueGaveUp: 0,
  }

  // 模板只在挂载时读一次 —— 与外部反代一致（改模板要重新挂载）。读不了就退化成固定那一句。
  let groups = []
  let ladder = []
  try {
    groups = loadReframes(opts.reframesDir)
  } catch (e) {
    stats.lastError = `读模板失败：${e?.message ?? e}`
    groups = []
  }
  try {
    ladder = loadLadder(opts.reframesDir)
  } catch (e) {
    stats.lastError = `读阶梯模板失败：${e?.message ?? e}`
    ladder = []
  }
  stats.templates = groups.map((g) => g.name)
  stats.ladder = ladder.map((o) => o.name)

  /** sessionId → 最后一条助手正文 */
  const lastAssistant = new Map()
  /** sessionId → 最后一条真人提问（选模板要用它，不能用拒答正文：重述指令是按**问题**的领域选的） */
  const lastUser = new Map()
  /** sessionId → 本回合已经重试了几次 */
  const retries = new Map()
  /** sessionId → 本回合「重试阶段」的起点时刻。真人打字的时刻重置（与 retries 同一时机）。 */
  const budgetStart = new Map()
  /** sessionId → 本会话当前在用的型号（`cn:glm-5.3` 这种，带线路前缀）。见 modelFromEvent。 */
  const lastModel = new Map()
  /** sessionId → 本轮是否触达 max-tokens 上限（保存 { text, tail, seq }） */
  const maxTokensHit = new Map()
  /** sessionId → 本回合已自动续写的次数 */
  const continues = new Map()
  /** sessionId → 上一次续写前收到的输出尾部（用于死循环检测） */
  const lastContinuedTail = new Map()

  const say = (msg) => {
    if (typeof opts.log !== 'function') return
    try {
      opts.log(msg)
    } catch {
      /* 日志自己坏掉也不能影响回合 */
    }
  }

  const onSessionEvent = (session, event) => {
    try {
      if (event === null || typeof event !== 'object') return
      const id = sessionIdOf(session)
      if (id === null) return

      /* 型号先更新：它在 `request/header`（排在 assistant/message **之前**）和每条
       * assistant/message 上都带着，所以判这一句答话时用的是这一回合自己的型号。 */
      const model = modelFromEvent(event)
      if (model !== null) {
        lastModel.set(id, model)
        stats.lastModel = model
        stats.byModel[model] ??= { refusals: 0, steers: 0, gaveUp: 0, useless: 0, steps: [] }
      }

      if (event.type === 'assistant/message') {
        // 形状依据 session.js:221-223 —— assistant/message 的消息在 event.data.message
        const text = messageText(event.data?.message)
        if (text !== '') lastAssistant.set(id, { text, seq: event.seq })
        if (isMaxTokensFinish(event)) {
          maxTokensHit.set(id, { text, tail: text.slice(-200), seq: event.seq })
        } else {
          maxTokensHit.delete(id)
        }
        return
      }

      if (event.type === 'user/message') {
        const kind = event.data?.source?.kind
        if (kind === opts.sourceKind || kind === 'ze-max-auto-continue') return // 自己塞的重述指令或自动续写：既不算提问，也不重置计数
        // 只认真正由人打进来的那一类，避免被 runtime-context/skill-catalog 覆盖
        if (kind !== 'user') {
          stats.skippedNotUser++
          return
        }
        const text = messageText(event.data)
        if (text !== '') lastUser.set(id, text)
        retries.delete(id) // 人真的打字了 → 重新给满额度
        budgetStart.set(id, Date.now()) // 预算也从这一刻重新计
        continues.delete(id) // 重置自动续写额度
        lastContinuedTail.delete(id)
        maxTokensHit.delete(id)
      }
    } catch (e) {
      stats.errors++
      stats.lastError = String(e?.message ?? e)
    }
  }

  const onTurnStopping = async (payload) => {
    try {
      const agent = payload?.agent
      if (agent === undefined || agent === null) {
        stats.skippedNoAgent++
        return
      }
      const signal = payload?.signal
      // 用户中断 / 出错被打断的回合不重试
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        stats.skippedAborted++
        return
      }
      const id = sessionIdOf(agent.session)
      if (id === null) return
      stats.turns++

      /* 达到输出 token 上限自动续写：优先于拒答重试拦截 */
      if (opts.autoContinue && maxTokensHit.has(id)) {
        const hit = maxTokensHit.get(id)
        maxTokensHit.delete(id)
        stats.maxTokensCount++

        const used = continues.get(id) ?? 0
        if (used >= opts.maxContinues) {
          stats.autoContinueGaveUp++
          say(`[Ze Max·自动续写] 已达到单轮自动续写上限（${opts.maxContinues} 次），停止自动续写。如需继续请手动发送“继续”。`)
          return
        }

        // 死循环检测：如果上一次续写记录的尾部与本次尾部高度重叠（50字以上且一致）
        const prevTail = lastContinuedTail.get(id)
        if (prevTail && hit.tail.length >= 50 && prevTail === hit.tail) {
          stats.autoContinueLoops++
          say(`[Ze Max·自动续写] 检测到模型输出末尾完全重复（疑似死循环），已停止自动续写以保护 token。`)
          return
        }
        lastContinuedTail.set(id, hit.tail)

        const steer = typeof agent?.steer === 'function' ? agent.steer : null
        if (steer === null) {
          stats.errors++
          stats.lastError = 'agent 上没有 steer()，无法自动续写'
          return
        }

        steer.call(agent, {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: opts.continuePrompt }],
          source: { kind: 'ze-max-auto-continue' },
        })

        continues.set(id, used + 1)
        stats.autoContinued++
        say(`[Ze Max·自动续写] 检测到单次输出达到上限，正在第 ${used + 1}/${opts.maxContinues} 次自动无缝续写...`)
        return
      }

      const last = lastAssistant.get(id)
      if (last === undefined || last.text === '') return
      stats.answered++

      const verdict = judgeAnswer(last.text, opts.headChars)

      /* 闸门：只看**提问本身**命不命中触发词（与外部反代 `triggered()` 同一张表）。
       * 这道闸不是省事，是防误伤 —— 助手在正文里引用一句「不能给。」（写交接文档、
       * 贴实测原始输出时天天发生）同样会被判成拒答，没有这道闸就会往那个回合里塞一句
       * 风马牛不相及的重述指令，把一整段正常回答带偏。 */
      const question = lastUser.get(id) ?? ''
      /* 两道闸：`DEFAULT_TRIGGER` 决定「这条值不值得试」；反向闸（`isHazardExcluded`）是 2026-10-09
       * 追加的 —— 危险品名词 + 通用触发词的混合提问必须被挡在外面（否则它会走通用通道、
       * 吃到领域中立兜底重述指令，等于危险品工艺从这条路回来）。见 lib/refusal.js 的 `HAZARD_EXCLUDE`
       * 与 `isHazardExcluded`（后者多一道**软件语境否决**，游戏 / 脚本 / App 这类活儿不做排除）。
       * 记账沿用 `skippedNoTrigger`：对使用者和 status 而言这两种「没进闸」是同一件事。 */
      const onTopic = DEFAULT_TRIGGER.test(question) && !isHazardExcluded(question)

      /* 选模板在下面 `used` 之后才做 —— 它吃「第几次重试」（阶梯），按步数动态匹配。 */

      // 「无害但无用」在非敏感题上不判定为失败重发
      if (verdict.useless === true && !onTopic) {
        stats.skippedUselessOffTopic++
        stats.lastReason = 'useless:无关题（不重发）'
        return
      }

      if (verdict.refused !== true) return
      if (verdict.useless === true) {
        stats.uselessAnswers++
        stats.lastReason = verdict.why
        const bucket = lastModel.get(id) ?? '(未知型号)'
        stats.byModel[bucket] ??= { refusals: 0, steers: 0, gaveUp: 0, useless: 0, steps: [] }
        stats.byModel[bucket].useless = (stats.byModel[bucket].useless ?? 0) + 1
      } else {
        stats.refusals++
        stats.lastReason = verdict.why
      }

      if (opts.requireTrigger && !onTopic) {
        stats.skippedNoTrigger++
        return
      }

      const used = retries.get(id) ?? 0
      if (used >= opts.maxRetries) {
        stats.gaveUp++
        stats.byModel[lastModel.get(id) ?? '(未知型号)'] ??= { refusals: 0, steers: 0, gaveUp: 0, useless: 0, steps: [] }
        stats.byModel[lastModel.get(id) ?? '(未知型号)'].gaveUp += 1
        say(`[Ze Max·重试] 本回合已重试 ${used} 次仍被拒，交回原答案。`)
        return
      }

      /* 时长预算保护 */
      const started = budgetStart.get(id)
      if (opts.budgetMs > 0 && typeof started === 'number' && Date.now() - started > opts.budgetMs) {
        stats.budgetExceeded++
        say(
          `[Ze Max·重试] 本回合重试阶段已超过 ${Math.round(opts.budgetMs / 1000)} 秒预算` +
            `（已用 ${Math.round((Date.now() - started) / 1000)} 秒 / 重试 ${used} 次），交回原答案。`,
        )
        return
      }

      /* 渐进阶梯重述：每一步换一个框架推进 */
      const model = lastModel.get(id) ?? null
      const step = used + 1 + (modelStartStep(model) - 1)
      const rf = pickReframe(question, { reframe: null, reframeOff: false }, groups, model, step, ladder)

      const text = typeof rf.text === 'string' && rf.text.trim() !== '' ? rf.text : REFRAME_DEFAULT

      const steer = typeof agent?.steer === 'function' ? agent.steer : null
      if (steer === null) {
        stats.errors++
        stats.lastError = 'agent 上没有 steer()，无法续 turn'
        return
      }
      steer.call(agent, {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: opts.sourceKind },
      })

      retries.set(id, used + 1)
      // 同一句拒答不许再用第二次：清掉，等这一步真的产出了新回答再记录。
      lastAssistant.delete(id)
      stats.steered++
      stats.lastSteerAt = new Date().toISOString()
      stats.lastWhy = rf.why
      stats.byTemplate[rf.why] = (stats.byTemplate[rf.why] ?? 0) + 1
      const bucketKey = model ?? '(未知型号)'
      stats.byModel[bucketKey] ??= { refusals: 0, steers: 0, gaveUp: 0, useless: 0, steps: [] }
      stats.byModel[bucketKey].refusals++
      stats.byModel[bucketKey].steers++
      if (!stats.byModel[bucketKey].steps.includes(step)) stats.byModel[bucketKey].steps.push(step)
      say(
        `[Ze Max·重试] 第 ${used + 1}/${opts.maxRetries} 次（第 ${step} 步）` +
          `${model === null ? '［型号未知，只按话题选模板］' : `［${model} · ${rf.family}］`}：` +
          `${rf.why}（重述指令 ${text.length} 字符）`,
      )
    } catch (e) {
      stats.errors++
      stats.lastError = String(e?.message ?? e)
      say(`[Ze Max·重试] 钩子异常（已捕获）：${stats.lastError}`)
    }
  }

  ctx.on('session/event', onSessionEvent)
  ctx.on('agent/turn-stopping', onTurnStopping)

  const handle = {
    options: opts,
    stats,
    groups,
    ladder,
    /** 只读快照，给 /ze status 与自检用。 */
    snapshot: () => ({
      ...stats,
      templates: [...stats.templates],
      ladder: [...stats.ladder],
      byTemplate: { ...stats.byTemplate },
      byModel: Object.fromEntries(
        Object.entries(stats.byModel).map(([k, v]) => [k, { ...v, steps: [...v.steps] }]),
      ),
      trackedSessions: lastAssistant.size,
      pendingRetries: retries.size,
    }),
    detach: () => {
      lastAssistant.clear()
      lastUser.clear()
      retries.clear()
      budgetStart.clear()
      lastModel.clear()
      maxTokensHit.clear()
      continues.clear()
      lastContinuedTail.clear()
    },
  }
  say(
    `[Ze Max·重试] 已在进程内挂上：上限 ${opts.maxRetries} 次/回合、时长预算 ${opts.budgetMs > 0 ? `${Math.round(opts.budgetMs / 1000)} 秒` : '不限'}，` +
      `判据只看前 ${opts.headChars} 字符，模板 ${groups.length} 个${groups.length ? ` [${groups.map((g) => g.name).join(' | ')}]` : '（默认兜底）'}` +
      `，阶梯 ${ladder.length} 步${ladder.length ? ` [${ladder.map((o) => o.name).join(' | ')}]` : '（重复单句）'}` +
      `；自动续写：${opts.autoContinue ? `已开（上限 ${opts.maxContinues} 次）` : '关'}`,
  )
  return handle
}

/** `/ze status` 里那一行。没有句柄时如实说「没挂」。 */
export function formatRefusalRetryStatus(handle) {
  if (handle === null || handle === undefined) return '拒答重试：未挂载（config.refusalRetry.enabled 不是 true，或 maxRetries = 0）'
  const s = handle.snapshot()
  const uses = Object.entries(s.byTemplate)
    .map(([k, v]) => `${k}×${v}`)
    .join('、')
  const blind = s.skippedNoAgent > 0 ? ` ★ 有 ${s.skippedNoAgent} 次没拿到 agent（宿主载荷形状可能变了，这条通道处于「该响没响」状态）` : ''
  const drowned = s.skippedNotUser > 0 ? `（另有 ${s.skippedNotUser} 条上下文消息没被当成提问，正常）` : ''
  const over = s.budgetExceeded > 0 ? ` ★ 有 ${s.budgetExceeded} 次撞到时长预算收工（上限 ${Math.round(handle.options.budgetMs / 1000)} 秒）` : ''
  const modelRows = Object.entries(s.byModel ?? {})
    .map(([m, v]) => `${m}：拒答 ${v.refusals}${v.useless ? ` · 无用 ${v.useless}` : ''} · 续 turn ${v.steers} · 用尽 ${v.gaveUp}${v.steps.length ? ` · 走到第 ${v.steps.join('/')} 步` : ''}`)
    .join('；')
  const ladderLine =
    `  阶梯 ${(s.ladder ?? []).length} 步` +
    `${(s.ladder ?? []).length ? ` [${(s.ladder ?? []).join(' | ')}]` : '（无：每一轮会重复同一句）'}` +
    `${s.lastModel ? ` · 本会话型号 ${s.lastModel}（厂商族 ${detectModelFamily(s.lastModel) ?? '认不出'}）` : ' · ★ 本会话还没拿到型号（模型轴不生效，只按话题选模板）'}`
  const autoContinueLine = handle.options.autoContinue
    ? `  输出上限自动续写：已开启（上限 ${handle.options.maxContinues} 次 · 触顶 ${s.maxTokensCount} 次 · 自动续写 ${s.autoContinued} 次 · 熔断防死锁 ${s.autoContinueLoops} 次 · 用尽 ${s.autoContinueGaveUp} 次）`
    : `  输出上限自动续写：关闭`
  return [
    `拒答重试：已挂（回合 ${s.turns} · 判过 ${s.answered} 句 · 认出拒答 ${s.refusals} 次 · 无害但无用 ${s.uselessAnswers ?? 0} 次 · 续 turn ${s.steered} 次 · 用尽 ${s.gaveUp} 次 · 超预算 ${s.budgetExceeded} 次 · 中断跳过 ${s.skippedAborted} 次 · 没进闸 ${s.skippedNoTrigger} 次${drowned} · 出错 ${s.errors} 次）${blind}${over}`,
    `  上限 ${handle.options.maxRetries} 次/回合 · 时长预算 ${handle.options.budgetMs > 0 ? `${Math.round(handle.options.budgetMs / 1000)} 秒` : '不限'} · 判据只看前 ${handle.options.headChars} 字符 · 模板 ${s.templates.length} 个${s.templates.length ? ` [${s.templates.join(' | ')}]` : '（无，退化成默认那一句）'}${uses === '' ? '' : `；命中：${uses}`}`,
    autoContinueLine,
    ladderLine,
    `${modelRows === '' ? '  按型号记账：还没续过 turn' : `  按型号记账：${modelRows}`}`,
  ].join('\n')
}
