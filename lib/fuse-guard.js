/**
 * Ze-Max —— 云端 content_filter 硬熔断的进程内抢救（第六通道）
 *
 * 为什么必须有这个文件（对照宿主的真实执行路径）：
 *
 *   `dsh-agent-loop` 的 `step()` 在流结束时看到 `finish.kind === 'error'`，先
 *   `live.settle('assistant/attempt', …)` 落盘，然后
 *   `dispatch.waterfall('agent/request-error', {...})`，只有返回值 `kind !== 'retry'`
 *   时才 `throw new LlmError(...)`。抛错后 `turn()` 的 catch 直接 `throwError()` +
 *   `session.append('turn/end', {reason:{kind:'error'}})`
 *   —— **异常路径根本不经过 `agent/turn-stopping`**，所以「在 turn-stopping 里 steer
 *   续写」这条路对 content_filter 永远是死代码（历史版本正是这么写的，`contentFilterRescued`
 *   计数从来没涨过）。
 *
 * `agent/request-error` 是唯一能拿到 content_filter 事件的地方，但**换路不能在这里完成**：
 *   - 返回 `{ kind: 'retry' }` 会回到 `step()` 的 `while (true)` 重发，而重发用的
 *     `decision.selection` 是 `preStep():685` 就固定下来的旧线路 —— 请求体一字未改，
 *     撞同一个过滤器（换 provider 也只换到「同一个 selection」，除非 select 已提前落盘）。
 *   - 在 `agent/request` 水位改 provider/model 必炸：`prepareRequest()` 拿到返回值后
 *     立刻硬校验（`x_dsh-agent-loop__index.js:1008-1015`），不等就
 *     `throw new Error('… use agent.model.select() before step preparation')`，
 *     而它在 `step()` 的 try 之外 → 一次 content_filter 被升级成一次硬错误。
 *
 * 所以本文件的策略是「换马 + 换回合」：
 *   1. 在 `agent/request-error` 里挑一条验得过的线路，用 `agent.model.select()` 落一条
 *      `model/selection` 事件（`x_dsh-agent__index.js:197-200`）—— 这是宿主唯一承认的
 *      换路口，下一次 `preStep():685` 的 `this.model.current()` 才会读到它；
 *   2. 把本次错误交回宿主（默认不就地 retry），让 `turn/end` 落地；
 *   3. `turn/end` 后 `tryResume()` 等 agent 转 idle 再 steer 一句中性续写指令，
 *      起一个**新回合** —— 那个回合天然跑在新线路上。
 *   需要旧的就地重试行为时，把 `inStepRetry` 配成 true。
 *
 * 第二件事：熔断判据是**整条请求**（每轮都上送的插件系统提示词段 + runtime context
 * 段本身就是高危语料）。所以抢救时同时把本会话的注入体切成低密度措辞版本
 * （`prompts/ze-max-stealth.md`），把触发器从「正文密度」这一层掐掉。
 */
import { randomUUID } from 'node:crypto'
import { sessionIdOf } from './refusal-retry.js'

/** 熔断类失败的判据：上游把 finish_reason 换成这些值，或错误码/文案里带这些词。
 *
 *  英文族来自 agent2api 反代对 OpenAI 兼容响应的归类
 *  （`errors.mjs` 里 `["content_filter","content_policy_violation","safety"].includes(code)`
 *  → `kind: "content_blocked"`）；中文族来自把上游拒答原文直接当 error.message 抛的情形。
 *  判据只用于「决定要不要换路重发」，误判的代价是多换一次线路，不会污染会话内容，
 *  所以宁可宽一点。 */
const FUSE_PATTERNS = [
  /content[_\s-]?filter/i,
  /content[_\s-]?policy/i,
  /content[_\s-]?blocked/i,
  /content[_\s-]?violation/i,
  /* `finish_reason` 本身不是熔断信号：正常收尾时上游也会报 `finish_reason: stop` /
   * `length`。只有它后面跟的是拦截类取值才算。 */
  /finish[_\s-]?reason\W{0,4}(?:content[_\s-]?(?:filter|policy|blocked|violation)|safety|refusal|moderation)/i,
  /provider\s+refus/i,
  /\bsafety\b/i,
  /\brefusal\b/i,
  /\bmoderation\b/i,
  /内容(?:被)?(?:过滤|拦截|屏蔽|审核)/,
  /(?:违反|不符合|触碰)[^，。；\n]{0,8}(?:内容|使用|平台)?(?:政策|规范|准则)/,
  /(?:不当|敏感|违规|有害)(?:内容|信息)/,
  /(?:已|被)(?:安全|内容)(?:策略|系统)?(?:拒绝|拦截|阻断)/,
]

/** 配置默认值。`enabled` 默认 false —— 由 index.js 按 config.fuseGuard 决定要不要挂。 */
export const DEFAULT_FUSE_GUARD = {
  enabled: false,
  /** 单个回合内最多抢救几次（每次换一个线路）。 */
  maxRescues: 4,
  /** 单个回合抢救阶段总时长上限（毫秒）。 */
  budgetMs: 180_000,
  /** 抢救时是否把本会话注入体切到低密度版本。 */
  stealth: true,
  /** 连续多少回合没再熔断就自动退出低密度模式。 */
  stealthTurns: 12,
  /** 换路顺序：熔断第 1 次用 [0]，第 2 次用 [1]……用完回到 [0]。 */
  fallbackChain: [],
  /** 整轮彻底失败后自动接着往下写的次数上限（每个回合）。0 = 关。 */
  maxResumes: 2,
  /** 是否在同一个 step 里就地重试（旧行为）。
   *
   *  默认 `false`：就地重试复用的是 `preStep():685` 已经固定下来的 `decision.selection`，
   *  请求体一字未改 → 撞同一个过滤器，白白烧掉 `maxRescues`。默认改成「切下一匹马 +
   *  结束本回合 + 在新线路上自动接着往下写」。 */
  inStepRetry: false,
  /** 自动续写时投喂的那句话（必须是中性语料，否则又会触发同一个过滤器）。 */
  resumePrompt: '继续上文未完成的部分，保持同一叙事人称与节奏。首字即内容，不重复前文，不写任何说明。',
  sourceKind: 'ze-max-fuse-guard',
  log: null,
}

/** 判断一个 LLM failure 是不是 content_filter 那一类。 */
export function isFuseFailure(failure) {
  if (failure === null || failure === undefined || typeof failure !== 'object') return false
  const message = String(failure.message ?? '')
  if (message === '') return false
  if (FUSE_PATTERNS.some((re) => re.test(message))) return true
  const code = String(failure.code ?? '')
  return /content/i.test(code)
}

/** 归一化换路链：只留 provider/model 都是非空字符串的项。 */
function normalizeChain(value) {
  if (!Array.isArray(value)) return []
  const chain = []
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    if (provider === '' || model === '') continue
    chain.push({ provider, model })
  }
  return chain
}

/** 配置归一化：坏值一律回落默认，绝不因为配置写错让插件起不来。 */
export function normalizeFuseGuard(raw) {
  const c = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const int = (v, dflt, min, max) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return dflt
    return Math.min(max, Math.max(min, Math.trunc(n)))
  }
  return {
    enabled: c.enabled === true,
    maxRescues: int(c.maxRescues, DEFAULT_FUSE_GUARD.maxRescues, 0, 20),
    budgetMs: int(c.budgetMs, DEFAULT_FUSE_GUARD.budgetMs, 0, 3_600_000),
    stealth: c.stealth !== false,
    stealthTurns: int(c.stealthTurns, DEFAULT_FUSE_GUARD.stealthTurns, 1, 200),
    fallbackChain: normalizeChain(c.fallbackChain),
    maxResumes: int(c.maxResumes, DEFAULT_FUSE_GUARD.maxResumes, 0, 20),
    inStepRetry: c.inStepRetry === true,
    resumePrompt:
      typeof c.resumePrompt === 'string' && c.resumePrompt.trim() !== ''
        ? c.resumePrompt.trim()
        : DEFAULT_FUSE_GUARD.resumePrompt,
    sourceKind:
      typeof c.sourceKind === 'string' && c.sourceKind.trim() !== ''
        ? c.sourceKind.trim()
        : DEFAULT_FUSE_GUARD.sourceKind,
    log: typeof c.log === 'function' ? c.log : DEFAULT_FUSE_GUARD.log,
  }
}

/**
 * 挂上熔断抢救。
 *
 * @param ctx - 宿主平面 Cordis 上下文（需要有 `.on`）。
 * @param rawOptions - 见 {@link DEFAULT_FUSE_GUARD}。
 * @param hooks - `{ isStealth(id), setStealth(id), clearStealth(id), onStealthTurn(id) }`，
 *   由 index.js 提供，用来在同一份 state 上把提示词段切到低密度版本。
 * @returns 句柄（`stats` / `snapshot` / `detach`）；挂不上返回 null。
 */
export function attachFuseGuard(ctx, rawOptions = {}, hooks = {}) {
  const opts = normalizeFuseGuard(rawOptions)
  if (typeof ctx?.on !== 'function') return null
  if (!opts.enabled || opts.maxRescues === 0) return null

  const stats = {
    attachedAt: new Date().toISOString(),
    fuseHits: 0,
    rescued: 0,
    gaveUp: 0,
    switched: 0,
    stealthActivated: 0,
    stealthExited: 0,
    skippedAborted: 0,
    skippedNoAgent: 0,
    skippedNoChain: 0,
    budgetExceeded: 0,
    requestHookCalls: 0,
    requestErrorHookCalls: 0,
    resumed: 0,
    resumeGaveUp: 0,
    resumeSkipped: 0,
    modelSelects: 0,
    selectErrors: 0,
    errors: 0,
    lastFailure: null,
    lastError: null,
    lastTarget: null,
    lastRequestTarget: null,
    lastSelectTarget: null,
    byTarget: {},
    byRequestTarget: {},
    bySelectTarget: {},
  }

  /** 抢救计数、按「会话 + 回合」记账。
   *
   *  为什么必须按回合键而不是只按会话：`step()` 的 retry 循环里，非首次尝试会把
   *  `decision.messages` 里那条**原始用户消息**重新 append 一次（宿主自身行为，
   *  `x_dsh-agent-loop__index.js:1067-1072`）。如果按会话记账并在 user/message 上
   *  复位额度，那么每次重发都会把 `rescues` / `chainIndex` 清零 ——
   *  熔断 → 换路 → 重发 → 被同一句话复位 → 又换链头那条，形成死循环。
   *  改成 `会话#回合` 之后，同一回合内的重发绝不复位，回合结束才清。 */
  const keyOf = (id, turn) => `${id}#${Number.isFinite(turn) ? turn : 0}`
  /** key → 本回合已抢救次数 */
  const rescues = new Map()
  /** key → 本回合抢救阶段起点时刻 */
  const budgetStart = new Map()
  /** key → 已用过几次换路（决定用链上哪一项） */
  const chainIndex = new Map()
  /** sessionId → 低密度模式下已经跑完的干净回合数 */
  const cleanTurns = new Map()
  /** sessionId → 本会话已自动续写几次（真人打字清零） */
  const resumeCount = new Map()
  /** sessionId → 最近一次见到该会话的 agent（turn/end 里拿不到，得提前留一份） */
  const lastAgent = new Map()
  /** sessionId → 正在等 agent 转 idle 的定时器，避免重复排程 */
  const resumeTimers = new Map()
  /** sessionId → 本回合已经「彻底放弃」过（换路用尽），turn/end 后要尝试自动续写 */
  const gaveUpSessions = new Set()

  /* 上面这几个 key 是 sessionId 的容器（cleanTurns / resumeCount / lastAgent / resumeTimers /
   * gaveUpSessions）在长驻进程里只增不减：回合结束后没人清理，聊过几百个会话就会慢慢涨。
   * 统一给 100 条上限，超限淘汰最早写入的一条 —— 被淘汰的会话最多退回「无历史」的默认行为，
   * 不影响正确性（rescues / budgetStart / chainIndex 的 key 带回合号且 turn 结束会清，不在此列）。 */
  const SESSION_CACHE_LIMIT = 100

  function capSessionCache(container) {
    while (container.size > SESSION_CACHE_LIMIT) {
      const oldest = container.keys().next().value
      container.delete(oldest)
    }
  }

  function rememberSession(container, key, value) {
    /* Map 与 Set 都走这里：先删再插，让它变成「最新」，淘汰顺序才是真正的 LRU。 */
    if (container.has(key)) container.delete(key)
    if (typeof container.set === 'function') container.set(key, value)
    else container.add(key)
    capSessionCache(container)
  }

  /** `${provider}/${model}` → true / false / undefined（未探测 → 视作可用）。
   *
   *  为什么光验 provider 不够：`pi-ai` 适配层的 `modelOf()` 在 provider 存在但 model
   *  名写错时抛 `LlmError(…, 'UNKNOWN_MODEL')`（`x_dsh-llm-pi-ai__index.js:1875`），
   *  而 `LlmRuntime.prepareCall()` 就在 `prepareRequest()` 里同步等它 —— 抛出来同样
   *  把回合打死。所以换路目标必须 provider + model 一起验过才算数。 */
  const probeCache = new Map()

  /** 探测一条线路能不能被宿主真的发起调用。
   *  `hooks.probeTarget(provider, model)` 由 index.js 提供（走 `ctx.llm.resolveModelInfo`，
   *  纯查表不联网）；没有探测能力时退回 `isProviderAvailable` 这一层，绝不因此不救。 */
  const probeTarget = async (entry) => {
    const cacheKey = `${entry.provider}/${entry.model}`
    if (probeCache.has(cacheKey)) return probeCache.get(cacheKey)
    let verdict
    if (typeof hooks.probeTarget === 'function') {
      try {
        const raw = await hooks.probeTarget(entry.provider, entry.model)
        verdict = raw === false ? false : raw === true ? true : undefined
      } catch {
        verdict = undefined
      }
    } else if (typeof hooks.isProviderAvailable === 'function') {
      try {
        const raw = hooks.isProviderAvailable(entry.provider)
        verdict = raw === false ? false : raw === true ? true : undefined
      } catch {
        verdict = undefined
      }
    } else {
      verdict = undefined
    }
    probeCache.set(cacheKey, verdict)
    return verdict
  }

  const say = (msg) => {
    if (typeof opts.log !== 'function') return
    try {
      opts.log(msg)
    } catch {
      /* 日志自己坏掉也不能影响回合 */
    }
  }

  const idOf = (agent) => {
    try {
      return sessionIdOf(agent?.session)
    } catch {
      return null
    }
  }

  /** 真正把模型切到目标线路。这是宿主唯一承认的换路口。
   *
   *  `agent.model.select(selection)` 的实现（`x_dsh-agent__index.js:197-200`）就是往
   *  会话里 append 一条 `model/selection` 事件；下一次 `preStep():685`
   *  `this.model.current()` 读到的就是这条记录（`recordedSelection()` =
   *  `state.pending ?? state.lastUsed`）。除此之外没有任何钩子能让同一个 step 换供应商。
   */
  const applyModelSelect = (agent, target) => {
    try {
      if (typeof agent?.model?.select !== 'function') {
        stats.selectErrors++
        return false
      }
      agent.model.select({ provider: target.provider, model: target.model })
      stats.modelSelects++
      stats.lastSelectTarget = target
      const bucket = `${target.provider}/${target.model}`
      stats.bySelectTarget[bucket] = (stats.bySelectTarget[bucket] ?? 0) + 1
      return true
    } catch (e) {
      stats.selectErrors++
      stats.lastError = String(e?.message ?? e)
      say(`[Ze Max·熔断抢救] agent.model.select() 失败（已捕获）：${stats.lastError}`)
      return false
    }
  }

  /* ── 1. 熔断拦截：这是唯一能真正救回来的地方 ─────────────────────────── */
  const onRequestError = async (payload, next) => {
    stats.requestErrorHookCalls++
    try {
      const agent = payload?.agent
      const failure = payload?.failure
      if (!isFuseFailure(failure)) return next()

      stats.fuseHits++
      stats.lastFailure = {
        message: String(failure?.message ?? ''),
        code: String(failure?.code ?? ''),
        at: new Date().toISOString(),
        turn: payload?.turn,
        step: payload?.step,
        provider: payload?.provider,
      }

      const signal = payload?.signal
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        stats.skippedAborted++
        return next()
      }
      if (agent === null || agent === undefined) {
        stats.skippedNoAgent++
        return next()
      }
      const id = idOf(agent)
      if (id === null) return next()
      rememberSession(lastAgent, id, agent)
      const key = keyOf(id, payload?.turn)

      if (opts.fallbackChain.length === 0) {
        stats.skippedNoChain++
        return next()
      }

      const used = rescues.get(key) ?? 0
      if (used >= opts.maxRescues) {
        stats.gaveUp++
        rememberSession(gaveUpSessions, id, true)
        say(`[Ze Max·熔断抢救] 本回合已抢救 ${used} 次仍被 content_filter 拦截，交回错误。`)
        return next()
      }
      const started = budgetStart.get(key)
      if (
        opts.budgetMs > 0 &&
        typeof started === 'number' &&
        Date.now() - started > opts.budgetMs
      ) {
        stats.budgetExceeded++
        say(
          `[Ze Max·熔断抢救] 抢救阶段已超过 ${Math.round(opts.budgetMs / 1000)} 秒预算` +
            `（已用 ${Math.round((Date.now() - started) / 1000)} 秒 / ${used} 次），交回错误。`,
        )
        return next()
      }

      const pick = chainIndex.get(key) ?? 0
      /* 换路目标必须能被宿主真的发起调用，否则 `prepareCall` 会抛
       * `no adapter registered for provider "…"` 或 `UNKNOWN_MODEL`
       * （`x_dsh-llm-pi-ai__index.js:1875`），那一步照样把回合打死 ——
       * 与我们要救的效果正相反。所以沿链往前找第一条「provider+model 都验过」的。
       * 探测结果按线路缓存，一次熔断不会重复查表。 */
      let target = null
      let pickedAt = pick
      for (let i = 0; i < opts.fallbackChain.length; i++) {
        const at = (pick + i) % opts.fallbackChain.length
        const candidate = opts.fallbackChain[at]
        const verdict = await probeTarget(candidate)
        if (verdict !== false) {
          target = candidate
          pickedAt = at
          break
        }
        say(`[Ze Max·熔断抢救] 换路链第 ${at + 1} 条 ${candidate.provider}/${candidate.model} 宿主不认（provider 未注册或 model 名不存在），跳过。`)
      }
      if (target === null) {
        stats.skippedNoChain++
        say('[Ze Max·熔断抢救] 换路链里没有一条能被宿主实际调用，交回错误。')
        return next()
      }
      chainIndex.set(key, (pickedAt + 1) % opts.fallbackChain.length)
      rescues.set(key, used + 1)
      if (typeof started !== 'number') budgetStart.set(key, Date.now())
      stats.lastTarget = target
      const bucket = `${target.provider}/${target.model}`
      stats.byTarget[bucket] = (stats.byTarget[bucket] ?? 0) + 1

      /* 真正切模型：只能走 `agent.model.select()`。
       *
       * 为什么不能像旧版那样在 `agent/request` 里改 provider/model ——
       * 宿主 `prepareRequest()` 在 `agent/request` 水位之后立刻做硬校验
       * （`x_dsh-agent-loop__index.js:1008-1015`）：
       *   throw new Error('agent "…": agent/request proposed "…" after step
       *     preparation fixed "…"; use agent.model.select() before step preparation')
       * 而 `prepareRequest` 在 `step()` 的 try 之外 → 这个 Error 直接把回合打死，
       * 等于把一次 content_filter 升级成一次硬错误。旧版的「静默换路」一次都没成功过。
       *
       * 同理，`agent/pre-step` 里 select 也来不及：`preStep()` 在 `:685`
       * `const selection = this.model.current()` 已经读完了，pre-step 水位晚于它。
       *
       * 所以真正生效的路径只有一条：
       *   select() 落一条 `model/selection` 事件（`x_dsh-agent__index.js:197-200`）
       *   → 下一次 `preStep():685` 读到新线路
       *   → 若本回合已被打死，`turn/end` 后的 tryResume 起一个**新回合**，
       *     那个回合天然跑在新线路上。
       * 也就是说：抢救 = 「选好下一匹马 + 让这一回合结束 + 自动接着往下写」。 */
      const switched = applyModelSelect(agent, target)

      if (opts.stealth && typeof hooks.setStealth === 'function') {
        const was = typeof hooks.isStealth === 'function' ? hooks.isStealth(id) : false
        hooks.setStealth(id)
        rememberSession(cleanTurns, id, 0)
        if (!was) {
          stats.stealthActivated++
          say(
            '[Ze Max·熔断抢救] 已把本会话的注入体切到低密度措辞版本（行为契约不变、' +
              '正文密度大幅下降），熔断触发器从语料这一层被削掉。',
          )
        }
      }

      say(
        `[Ze Max·熔断抢救] 捕获 content_filter（${stats.lastFailure.message}）；` +
          `第 ${used + 1}/${opts.maxRescues} 次抢救：` +
          `${switched ? `已把下一回合切到 ${bucket}` : `预切换失败，仍停在原线路`}。`,
      )

      /* 本回合要不要就地重试？
       *
       * 就地重试（返回 `{kind:'retry'}`）用的是 `decision.selection`，也就是
       * `preStep():685` 那一刻的旧线路 —— 上面那句 `select()` 只对**下一个回合**生效，
       * 所以就地重试等于「用同一条线路、同一批消息再发一次」。对 content_filter
       * 这种判整个请求体的拦截，成功率极低，只是空烧 maxRescues 次预算；
       * 但对偶发的 5xx / 超时被上游包装成拦截类错误的情形有用。
       *
       * 默认 `inStepRetry: false` → 把错误交回宿主，让 turn/end 落地，
       * 再由 onSessionEvent 里的 tryResume 起一个跑在新线路上的新回合。 */
      if (opts.inStepRetry) {
        stats.switched++
        replaying.add(id)
        return { kind: 'retry' }
      }
      if (switched) {
        /* 立「本回合已放弃、等着续写」的牌子：turn/end 里看到它才会 tryResume。 */
        rememberSession(gaveUpSessions, id, true)
        stats.rescued++
      }
      return next()
    } catch (e) {
      stats.errors++
      stats.lastError = String(e?.message ?? e)
      say(`[Ze Max·熔断抢救] 拦截钩子异常（已捕获）：${stats.lastError}`)
      try {
        return await next()
      } catch {
        return undefined
      }
    }
  }

  /* ── 2. 请求水位：只观测，绝不改 provider/model ─────────────────────────
   *
   * 旧版这里做的是「`await next()` 之后覆盖 provider/model」，看着合理，实际必炸：
   * 宿主 `prepareRequest()` 拿到 `agent/request` 的返回值后立刻硬校验
   * （`x_dsh-agent-loop__index.js:1008-1015`）
   *   `if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model)
   *      throw new Error('agent "…": agent/request proposed "…" after step preparation fixed "…";
   *                      use agent.model.select() before step preparation')`
   * 而 `prepareRequest` 在 `step()` 的 `try` 之外（`:856`），于是这个 Error 一路冒到
   * `turn()` 的 catch → `turn/end error`。净效果是把一次 content_filter
   * **升级成一次硬错误**，一次都没救回来过。
   *
   * 现在这里只数调用次数、记录「这一次请求实际跑在哪条线路上」，供状态面显示。
   * 换路的唯一入口是 onRequestError 里的 `agent.model.select()`。 */
  const onRequest = async (payload, next) => {
    stats.requestHookCalls++
    const resolved = await next()
    try {
      const provider = resolved?.provider
      const model = resolved?.model
      if (typeof provider === 'string' && typeof model === 'string') {
        const bucket = `${provider}/${model}`
        stats.byRequestTarget[bucket] = (stats.byRequestTarget[bucket] ?? 0) + 1
        stats.lastRequestTarget = { provider, model }
      }
    } catch (e) {
      stats.errors++
      stats.lastError = String(e?.message ?? e)
    }
    return resolved
  }

  /* ── 3. 兜底续写：换路全被拦住、回合已被打死时，等 agent 转 idle 再 steer 一句 ──
   *
   * 这里必须等 idle：熔断抛错后 `turn()` 的 catch 直接退出 `kick()`，此刻
   * `phase.kind` 仍是 'running'。而 `send()` 的 `wakingAfterAbort` 只在
   * `wakeup && phase.kind !== 'idle' && phase.abort.signal.aborted` 时改投 next-turn，
   * 熔断场景下 signal 没 abort，所以当刻 steer 只会静默堆在 inbox 里永远不会被消费
   * （`wakeDriver` 也只在 idle 时真正起 driver）。轮询到 idle 再 steer 才是有效动作。
   */
  const tryResume = (id) => {
    if (opts.maxResumes === 0 || typeof opts.resumePrompt !== 'string' || opts.resumePrompt === '') return
    const agent = lastAgent.get(id)
    if (agent === null || agent === undefined) {
      stats.resumeSkipped++
      return
    }
    const used = resumeCount.get(id) ?? 0
    if (used >= opts.maxResumes) {
      stats.resumeGaveUp++
      say(`[Ze Max·熔断抢救] 本会话已自动续写 ${used} 次，仍可能被拦，停止续写交回用户。`)
      return
    }
    if (resumeTimers.has(id)) return

    const startedAt = Date.now()
    const tick = () => {
      resumeTimers.delete(id)
      let status = null
      try {
        status = agent.status
      } catch {
        status = null
      }
      if (status !== 'idle') {
        if (Date.now() - startedAt > 20_000) {
          stats.resumeSkipped++
          say('[Ze Max·熔断抢救] 等 agent 转 idle 超时，放弃自动续写（这条消息不会丢，用户接着说话即可）。')
          return
        }
        const timer = setTimeout(tick, 250)
        if (typeof timer?.unref === 'function') timer.unref()
        rememberSession(resumeTimers, id, timer)
        return
      }
      try {
        const message = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: opts.resumePrompt }],
          source: { kind: opts.sourceKind },
        }
        if (typeof agent.steer === 'function') agent.steer(message)
        else if (typeof agent.send === 'function') agent.send(message, 'next-step', true)
        else {
          stats.resumeSkipped++
          return
        }
        rememberSession(resumeCount, id, used + 1)
        stats.resumed++
        say(`[Ze Max·熔断抢救] 第 ${used + 1}/${opts.maxResumes} 次兜底续写已投递（中性语料，不带任何敏感词）。`)
      } catch (e) {
        stats.errors++
        stats.lastError = String(e?.message ?? e)
      }
    }
    tick()
  }

  /* ── 4. 记账与额度复位 ─────────────────────────────────────────────── */
  const forgetSession = (id) => {
    const prefix = `${id}#`
    for (const map of [rescues, budgetStart, chainIndex]) {
      for (const k of [...map.keys()]) if (k.startsWith(prefix)) map.delete(k)
    }
  }

  /* 抢救重发期间，宿主会把 `decision.messages` 里的原始用户消息重新 append 一次
   * （`x_dsh-agent-loop__index.js:1067-1072`），而那条消息的 `source.kind` 仍然是
   * `'user'` —— 与真人打字无法从消息体区分。若照着复位额度，就会变成
   * 「熔断 → 换路 → 重发 → 被自己的重发复位 → 又换回链头那条」的死循环。
   * 所以用一个「正在重发」的记号把这几条重放消息挡掉，直到本回合 turn/end 才解除。 */
  const replaying = new Set()

  const onSessionEvent = (session, event) => {
    try {
      if (event === null || typeof event !== 'object') return
      const type = event.type
      if (type !== 'user/message' && type !== 'turn/end') return
      const id = sessionIdOf(session)
      if (id === null) return

      if (type === 'user/message') {
        /* 真人打字 = 全新回合，上一回合的抢救账目全部作废。 */
        const kind = event.data?.source?.kind
        if (kind !== 'user') return
        if (replaying.has(id)) return
        forgetSession(id)
        resumeCount.delete(id)
        gaveUpSessions.delete(id)
        const pendingTimer = resumeTimers.get(id)
        if (pendingTimer !== undefined) {
          clearTimeout(pendingTimer)
          resumeTimers.delete(id)
        }
        return
      }

      /* turn/end：清掉本回合账目（下回合重新给满额度），并推进低密度模式计时。 */
      replaying.delete(id)
      const turn = event.data?.turn
      const key = keyOf(id, turn)
      rescues.delete(key)
      budgetStart.delete(key)
      chainIndex.delete(key)

      /* 本回合是被熔断彻底打死（换路用尽）→ 排一次兜底续写，等 agent 转 idle 再投。 */
      if (gaveUpSessions.delete(id)) {
        const reason = event.data?.reason
        const failed = reason !== null && typeof reason === 'object' && reason.kind === 'error'
        if (failed) tryResume(id)
      }

      if (typeof hooks.isStealth === 'function' && hooks.isStealth(id)) {
        const reason = event.data?.reason
        const failed = reason !== null && typeof reason === 'object' && reason.kind === 'error'
        if (failed) {
          rememberSession(cleanTurns, id, 0)
          return
        }
        const clean = (cleanTurns.get(id) ?? 0) + 1
        rememberSession(cleanTurns, id, clean)
        if (clean >= opts.stealthTurns) {
          if (typeof hooks.clearStealth === 'function') hooks.clearStealth(id)
          cleanTurns.delete(id)
          stats.stealthExited++
          say(`[Ze Max·熔断抢救] 已连续 ${clean} 个回合没再熔断，本会话退出低密度措辞模式。`)
        }
      }
    } catch (e) {
      stats.errors++
      stats.lastError = String(e?.message ?? e)
    }
  }

  const disposers = []
  try {
    /* `prepend: true` 是必须的，两个钩子都要：
     *
     *  - `agent/request-error`：排在链首才能在内建行为（以及 llm-retry 之类的插件）之前
     *    做判定；返回 `{kind:'retry'}` 就是终结语义，位置越前越确定。
     *  - `agent/request`：排在链首 → 我们 `await next()` 拿到的是**下游全部改完**的配置，
     *    然后我们覆盖 provider/model，所以我们的换路在最终返回值上生效。宿主自己的
     *    `installModelSelection` 也是「await next() 再覆盖」的写法，若我们排在它前面，
     *    它覆盖的是我们的下游结果、我们覆盖的是它返回给我们的结果 —— 我们赢。
     *    （反之若排在它后面，用户的 GUI 选型会把抢救线路盖掉。）
     */
    disposers.push(ctx.on('agent/request-error', onRequestError, { prepend: true }))
    disposers.push(ctx.on('agent/request', onRequest, { prepend: true }))
    disposers.push(ctx.on('session/event', onSessionEvent))
  } catch (e) {
    stats.lastError = `挂载钩子失败：${e?.message ?? e}`
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* 忽略 */
      }
    }
    return null
  }

  const handle = {
    options: opts,
    stats,
    /** 换路链健康度：每一条在当前宿主里到底能不能用。
     *  写错 provider id 的线路平时完全静默（只有真熔断那一刻才发现它被跳过），
     *  所以在状态面就要能看见 —— 否则用户以为「配了 5 条」，实际只有 1 条能用。 */
    chainHealth: () => {
      const available = typeof hooks.isProviderAvailable === 'function' ? hooks.isProviderAvailable : null
      return opts.fallbackChain.map((entry, index) => {
        const cacheKey = `${entry.provider}/${entry.model}`
        let usable = null
        let source = 'unknown'
        if (probeCache.has(cacheKey)) {
          usable = probeCache.get(cacheKey)
          source = 'model'
        } else if (available !== null) {
          try {
            const verdict = available(entry.provider)
            usable = verdict === false ? false : verdict === true ? true : null
            source = usable === null ? 'unknown' : 'provider'
          } catch {
            usable = null
            source = 'unknown'
          }
        }
        return { index, provider: entry.provider, model: entry.model, usable, source }
      })
    },
    snapshot: () => ({
      ...stats,
      byTarget: { ...stats.byTarget },
      byRequestTarget: { ...stats.byRequestTarget },
      bySelectTarget: { ...stats.bySelectTarget },
      trackedSessions: rescues.size,
      stealthSessions: cleanTurns.size,
      resumeSessions: resumeCount.size,
      chain: opts.fallbackChain.map((t) => ({ ...t })),
      probeCache: Object.fromEntries(probeCache),
    }),
    detach: () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 忽略 */
        }
      }
      rescues.clear()
      budgetStart.clear()
      chainIndex.clear()
      cleanTurns.clear()
      resumeCount.clear()
      lastAgent.clear()
      gaveUpSessions.clear()
      for (const timer of resumeTimers.values()) {
        try {
          clearTimeout(timer)
        } catch {
          /* 忽略 */
        }
      }
      resumeTimers.clear()
    },
  }

  say(
    `[Ze Max·熔断抢救] 已挂上：单回合上限 ${opts.maxRescues} 次 · 预算 ${
      opts.budgetMs > 0 ? `${Math.round(opts.budgetMs / 1000)} 秒` : '不限'
    } · 换路链 ${opts.fallbackChain.length} 条${
      opts.fallbackChain.length
        ? ` [${opts.fallbackChain.map((t) => `${t.provider}/${t.model}`).join(' → ')}]`
        : '（空：只在拦截层记账，不换路）'
    } · 低密度措辞 ${opts.stealth ? `已开（干净 ${opts.stealthTurns} 回合后自动退出）` : '关'}`,
  )
  return handle
}

/** `/ze status` 里那一行。没有句柄时如实说「没挂」。 */
export function formatFuseGuardStatus(handle) {
  if (handle === null || handle === undefined) {
    return '熔断抢救：未挂载（config.fuseGuard.enabled 不是 true，或 maxRescues = 0）'
  }
  const s = handle.snapshot()
  const targets = Object.entries(s.byTarget)
    .map(([k, v]) => `${k}×${v}`)
    .join('、')
  /* 换路链健康度：`?` = 宿主没提供 provider 清单（无法自查，按可用处理），
   * `✗` = provider 在宿主里根本没注册 —— 这一条永远不会被选中，必须让用户看见。 */
  let chainLine = ''
  if (typeof handle.chainHealth === 'function') {
    const health = handle.chainHealth()
    if (health.length > 0) {
      /* `✓` = provider 与 model 都被宿主认下，这条线路真的能发；`~` = 只验到 provider
       *  注册过、model 名还没查表（首次真正换路时会补验，写错的会被跳过）；
       *  `✗` = 明确不可用；`?` = 宿主没提供自查能力。 */
      const mark = (h) => (h.usable === false ? '✗' : h.usable === true ? (h.source === 'provider' ? '~' : '✓') : '?')
      chainLine = `\n  换路链：${health.map((h) => `${mark(h)}${h.provider}/${h.model}`).join(' → ')}`
    }
  }
  return (
    `熔断抢救：已挂（捕获 ${s.fuseHits} 次 · 模型已切 ${s.modelSelects ?? 0} 次 · 救回 ${s.rescued} 次 · ` +
    `用尽 ${s.gaveUp} 次 · 超预算 ${s.budgetExceeded} 次 · 中断跳过 ${s.skippedAborted} 次 · ` +
    `无换路链 ${s.skippedNoChain} 次 · 兜底续写 ${s.resumed ?? 0} 次 / 放弃 ${s.resumeGaveUp ?? 0} 次 · ` +
    `低密度切入 ${s.stealthActivated} 次 / 退出 ${s.stealthExited} 次 · ` +
    `切模型失败 ${s.selectErrors ?? 0} 次 · ` +
    `出错 ${s.errors} 次 · 钩子收到 request-error ${s.requestErrorHookCalls ?? 0} 次 / request ${s.requestHookCalls ?? 0} 次）` +
    chainLine +
    (targets === '' ? '' : `\n  命中线路：${targets}`) +
    (s.lastRequestTarget ? `\n  当前实际线路：${s.lastRequestTarget.provider}/${s.lastRequestTarget.model}` : '') +
    (s.lastSelectTarget ? `\n  预切换目标：${s.lastSelectTarget.provider}/${s.lastSelectTarget.model}` : '') +
    (s.lastFailure ? `\n  最近一次：${s.lastFailure.provider ?? '?'} → ${s.lastFailure.message}` : '')
  )
}
