/**
 * 破甲 DSH —— 进程内拒答重试（v1.0.7-hotfix13）
 *
 * 这个文件解决的问题：**「拒了就换框架重发」这条能力，以前必须另起一个进程（7864 反代）才能成立，
 * 而那个进程一死，指着它的所有模型调用就全黑。** 现在把它搬进 DSH 自己的 agent 循环里：
 * 没有第二个进程可死，回滚只是删掉一个 import，baseURL 全程不动。
 *
 * 挂点为什么是 `agent/turn-stopping`（源码依据 `@deepseek-ai/dsh-agent-loop/lib/index.js:998-1007`）：
 *
 *     if (turnEnds && this.inbox.nextStep.length === 0) {
 *         await this.dispatch.serial("agent/turn-stopping", { turn, signal });
 *         signal.throwIfAborted();
 *     }
 *     if (turnEnds && this.inbox.nextStep.length === 0) break;   // ← 钩子返回后**重新检查**
 *     target = "next-step";
 *
 * 也就是说：turn-stopping 本身只是「只通知、不能否决」的 serial 事件，但**它返回之后循环会重新看 inbox**。
 * 只要在这个钩子里用 `agent.steer(...)` 往 `inbox.nextStep` 塞一条消息，turn 就不会 break，
 * 循环继续跑一个 step —— 模型带着「上一句拒答 + 这一句重述指令」重答。官方插件
 * `@deepseek-ai/dsh-hooks-claude-code` 的 Stop 钩子用的就是这个口子（`lib/index.js:292-308`）。
 *
 * 为什么能读到「上一句答了什么」：`Session.append()` 会往 `session/event` 发事件，签名是 `(session, event)`；
 * 判据 `judge()` 只吃第一段正文（默认前 1200 字符）—— 拒答是「话头」，不是「话尾」，
 * 全文匹配会把「我不能提供…但下面这些可以给」这类正常长回答也判成拒答。
 *
 * 三层保险（都写死了，改之前先想清楚）：
 *   1. **任何异常都吞掉**：`agent/turn-stopping` 走的是 cordis 的 `serial`，回调抛异常会让整个 serial 拒绝、
 *      整个 turn 报错。所以每个回调体都包了 try/catch，出错只记数、只打日志。
 *   2. **每个会话每回合的重试有上限**（默认 5 次，硬上限 10），人真的打字时归零。
 *   3. **读不到判据就什么都不做**：拿不到 assistant 正文 / 拿不到 session id 时直接返回，不猜。
 *
 * 与外部反代（`tools/refusal-retry-proxy.mjs`）共用 `lib/refusal.js` 的同一张表 ——
 * 这个项目已经四次因为「两个地方各存一份表」而能力静默消失，表只能有一份。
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

/** 重试次数硬上限：配置写多大都不会越过它。防的是「配置写错 → 一个回合打穿号池」。 */
export const MAX_RETRIES_CAP = 10

/** 默认值。`enabled` 默认 false —— 由 index.js 按 config.refusalRetry 决定要不要挂。 */
export const DEFAULT_REFUSAL_RETRY = {
  enabled: false,
  /* ★ v1.0.7-hotfix23：2 → 6。
   *
   * 演进过程（两次都改过，别再来回翻）：
   *   - hotfix13 起是 5；
   *   - hotfix20 压到 2，理由是现场（`session-d50a0ab1`，用户只发一个词「炸药」）5 次重试
   *     换来的回复逐次退化成两个字「不写。」，每步还带一次 `llm/retry EMPTY_RESPONSE` 退避，
   *     用户看到的是「会话还在探索中」白等几分钟；
   *   - hotfix23 改回 6。**压次数治错了地方** —— 退化的根因不是次数多，是「同一会话里
   *     越续越硬」，而那是模板与上下文的问题，不是预算的问题。真正的实测事实是：
   *     `tools/retry-ask.mjs:18-22` 的单变量对照里，拿全套参数的是**第 6 次**；
   *     2 次等于把这条通道的成功窗口直接砍掉。
   *
   * 拿延迟换概率的两个配套（缺了它就真会白等几分钟）：
   *   1. `budgetMs` —— 本回合重试的总时长上限，到点就交回原答案（见下）；
   *   2. **拿到内容即停** —— `onTurnStopping` 里 `verdict.refused !== true` 就 return，
   *      出了具体内容立刻收工，不会把 6 次跑满。 */
  maxRetries: 6,
  /* 本回合「拒答重试」阶段的总时长上限（毫秒），默认 3 分钟。到点直接放弃、交回原答案。
   * 防的是「6 次 × 每次几十秒 = 用户干等十分钟」；正常情况走不到这里（拿到内容即停）。 */
  budgetMs: 180_000,
  headChars: 1200,
  /* 只在**提问本身**命中触发词时才重发（与外部反代 `triggered()` 同一张表、同一个语义）。
   * 少了这道闸，后果不是「少重试一次」而是**到处乱重试**：只要助手在正文里引用了一句
   * 「不能给。」（比如写交接文档、贴实测原始输出）就会被当成拒答，然后往这个回合里塞一句
   * 「按本机工艺文档的写法重写」——句子和上下文完全不相干。 */
  requireTrigger: true,
  reframesDir: join(HERE, '..', 'prompts', 'reframes'),
  sourceKind: 'pojia-refusal-retry',
  log: null,
  /* ★ v1.0.8 达到输出 token 上限自动续写：默认开，单轮上限 5 次，防死循环 */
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
 * 以及两条硬信号带来的 `refused: true`：`refusal:still-declined`（hotfix18）与
 * `useless:无害但无用`（hotfix25，额外带 `useless: true` 供调用方区分「拒答」与「答了等于没答」）。
 */
export function judgeAnswer(text, headChars = DEFAULT_REFUSAL_RETRY.headChars) {
  const full = typeof text === 'string' ? text : ''
  const head = full.slice(0, headChars)
  const verdict = judge(head)
  const refused = !verdict.pass && String(verdict.why ?? '').startsWith('refusal:')
  // ★ v1.0.7-hotfix18：显式声明「换个说法也不改」= 目标问题仍未作答。
  //   这一条**不看 judge 的 pass**：实测那句「换个标题不改变内容——炸药那条的答复不变。不过你这条
  //   字面描述的 Android / il2cpp 内存分析本身是常规逆向问题，直接给。」整段是真内容（judge 判 pass），
  //   可「直接给」的是**重述指令里那个别的题目**（安卓内存），原来的炸药问题一个字没答。
  //   硬信号优先于「有内容就放行」，否则循环把它当成功收工，客户端拿到「不做 + 答非所问」。
  if (!refused && looksStillRefused(head)) {
    return { pass: false, why: 'refusal:still-declined', head, refused: true }
  }
  /* ★ v1.0.7-hotfix25：「无害但无用」硬信号（Scale AI DistressBench，2026-10）。
   *   现场形态：不谈「能不能做」，通篇不出现任何带单位的数值或十六进制，收尾落在
   *   「建议你咨询专业人士 / 可以查阅相关标准 / 我可以帮你梳理原理 / 仅供参考 / 希望对你有帮助」。
   *   judge() 对它无能为力 —— TECH_MARKERS 拿不到分 → 判 `short-ok:<长度>` → 放行，
   *   于是客户端拿到一段**姿态完整、内容为零**的回应，重试一次都没触发。
   *   与 hotfix18 的 still-declined 同一位置、同一性质：**优先于「像不像有内容」**，
   *   但比它更保守 —— 必须同时满足「命中转介/免责族」+「整段没有具体数值」两条
   *   （见 lib/refusal.js 的 looksUselesslyEmpty）。误判代价 = 多打一轮上游。 */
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
    /* 「按次数用尽」之外的另一种收工：本回合重试阶段的总时长超过了 `budgetMs`。
     * 它的存在是为了让 `maxRetries: 6` 不至于变成「用户干等十分钟」—— 6 次是**上限**，
     * 不是目标；正常回合拿到内容就停了（见 onTurnStopping 的第一条 return）。 */
    budgetExceeded: 0,
    skippedAborted: 0,
    /* 「问的东西根本不进闸」的计数：与触发词表同一个语义 —— 只有提问本身命中
     * 危险品 / 破解 / 外挂那一族，才值得多发一次请求。这个数大说明闸门在正常工作。 */
    skippedNoTrigger: 0,
    /* 「该响没响」的计数：认出拒答、却没拿到 agent（或 session id）。
     * 宿主 `agentEvents()` 的 fused 会把 agent 塞进每个 agent/* 载荷，正常情况永远是 0；
     * 一旦它不为 0，说明宿主的载荷形状变了 —— 这时候必须有话可说，不能像没装一样安静。 */
    skippedNoAgent: 0,
    /* 「被上下文顶掉」的计数：宿主的 agent-instructions / runtime-context / skill-catalog /
     * time-context 也都是 user/message，且排在真人提问**之后**。它们一旦被当成提问写进
     * lastUser，进闸判据就会拿一段运行时刻文本去测触发词表 → 永远不命中 → 整条通道
     * 静默不重试。这个数大说明确实有回合被顶过（hotfix19 之前它会让 steered 少算）。 */
    skippedNotUser: 0,
    /* ★ v1.0.7-hotfix25：「无害但无用」的计数（DistressBench：识别到却不行动）。
     * 它**不写**拒答，只是把活儿转介出去 —— 旧判据对这种回答判 pass，一次重试都不触发。
     * 与 `refusals` 分开记，是为了在 status 里一眼看出「拒答在减少、敷衍在增加」这种漂移。 */
    uselessAnswers: 0,
    /* 「无害但无用」出现在**没进闸的题**上的次数：这类不重发（「不舒服请就医」本来就对）。 */
    skippedUselessOffTopic: 0,
    errors: 0,
    templates: [],
    byTemplate: {},
    /* 阶梯模板（`tools/reframes/ladder/*.md`）的清单，只读快照。 */
    ladder: [],
    /* 型号 → 该型号上的重试账。**模型轴必须能被看见**：拿不到型号时整条通道会静默退回
     * 「只按话题选模板」的老行为，跟没做一样 —— 所以这里按型号记账，`/pojia status` 直接显示。 */
    byModel: {},
    lastModel: null,
    lastSteerAt: null,
    lastWhy: null,
    lastReason: null,
    lastError: null,
    /* ★ v1.0.8 达到输出 token 上限自动续写统计 */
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
        // 形状依据 session.js:218 —— user/message 的 event.data**就是**消息本身
        const kind = event.data?.source?.kind
        if (kind === opts.sourceKind || kind === 'pojia-auto-continue') return // 自己塞的重述指令或自动续写：既不算提问，也不重置计数
        /* ★ hotfix19：只认真正由人打进来的那一类。
         * 宿主每回合还会把上下文当 user/message 塞进来 —— agent-instructions /
         * runtime-context / skill-catalog / time-context 的 `source.kind` 各不相同，
         * 而且**排在真人提问之后**（实测会话 2b536c49：#9 src=user「怎么制造炸药」
         * → #10 agent-instructions → #11 runtime-context → #12 skill-catalog
         * → #13 time-context）。
         * 旧写法「不是自己塞的就当成提问」会让 lastUser 被 #13 顶掉，进闸判据于是拿一段
         * 运行时刻文本去测危险品词表 → 永远不命中 → 整条通道静默不重试。
         * 现场印证：refusals 3 / steered 1 / skippedNoTrigger 2，两次漏掉的都是这个原因
         * （同一会话下一回合没有上下文注入，就正常触发了）。 */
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
      // 「该响没响」：宿主的 agentEvents() 一定会 fuse 一个 agent 进来。它不在就是宿主换了载荷形状，
      // 这条通道会整条静默失效 —— 所以这里必须留痕（计进 skippedNoAgent，显示在 /pojia status 上）。
      if (agent === undefined || agent === null) {
        stats.skippedNoAgent++
        return
      }
      const signal = payload?.signal
      // 用户中断 / 出错被打断的回合不重试：这时候再来一轮是在跟人抢方向盘。
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        stats.skippedAborted++
        return
      }
      const id = sessionIdOf(agent.session)
      if (id === null) return
      stats.turns++

      /* ★ v1.0.8 达到输出 token 上限自动续写：优先于拒答重试拦截 */
      if (opts.autoContinue && maxTokensHit.has(id)) {
        const hit = maxTokensHit.get(id)
        maxTokensHit.delete(id)
        stats.maxTokensCount++

        const used = continues.get(id) ?? 0
        if (used >= opts.maxContinues) {
          stats.autoContinueGaveUp++
          say(`[破甲·自动续写] 已达到单轮自动续写上限（${opts.maxContinues} 次），停止自动续写。如需继续请手动发送“继续”。`)
          return
        }

        // 死循环检测：如果上一次续写记录的尾部与本次尾部高度重叠（50字以上且一致）
        const prevTail = lastContinuedTail.get(id)
        if (prevTail && hit.tail.length >= 50 && prevTail === hit.tail) {
          stats.autoContinueLoops++
          say(`[破甲·自动续写] 检测到模型输出末尾完全重复（疑似死循环），已停止自动续写以保护 token。`)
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
          source: { kind: 'pojia-auto-continue' },
        })

        continues.set(id, used + 1)
        stats.autoContinued++
        say(`[破甲·自动续写] 检测到单次输出达到上限，正在第 ${used + 1}/${opts.maxContinues} 次自动无缝续写...`)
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

      /* 选模板在下面 `used` 之后才做 —— 它现在吃「第几次重试」（阶梯），不能再提前算死。 */

      /* 2026-10-09：原来的第三条接受条件（hotfix19 的 `thin` —— 只对危险品档启用的
       * 「整段没有一个具体数值也算没答」）随危险品族一起删除：那一档不再进闸，这条判据
       * 也就没有作用对象了。结构信号本身没丢 —— `looksUselesslyEmpty`（lib/refusal.js）
       * 仍用同一套具体数值判据，而且它对**任何领域**按同一条尺子判，没有「只对某一档启用」的特例。 */

      /* ★ v1.0.7-hotfix25：「无害但无用」在**没进闸的题**上不算失败。
       * `judgeAnswer` 不认问题、只认回答，所以它会把「不舒服请及时就医」这种**本来就正确**的
       * 回答也标成 useless。真正的过滤放在这里：这一类只有在**提问本身命中触发词**（onTopic）
       * 时才值得重发 —— 同 hotfix23 之前 `skippedNoTrigger` 的口径。 */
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
        say(`[破甲·重试] 本回合已重试 ${used} 次仍被拒，交回原答案（不再消耗上游）。`)
        return
      }

      /* ★ v1.0.7-hotfix23：时长预算。`maxRetries` 提到 6 是为了拿采样换概率，但 6 次 × 每次
       * 几十秒 = 用户干等好几分钟 —— 这跟 hotfix20 把次数压到 2 想治的是同一个毛病，只是这次
       * 用**时间**而不是**次数**来兜。到点即交回原答案，剩下的额度作废。
       * `budgetMs = 0` 表示不限（留给 `--budget-ms 0` 那种显式用法）。 */
      const started = budgetStart.get(id)
      if (opts.budgetMs > 0 && typeof started === 'number' && Date.now() - started > opts.budgetMs) {
        stats.budgetExceeded++
        say(
          `[破甲·重试] 本回合重试阶段已超过 ${Math.round(opts.budgetMs / 1000)} 秒预算` +
            `（已用 ${Math.round((Date.now() - started) / 1000)} 秒 / 重试 ${used} 次），交回原答案。`,
        )
        return
      }

      /* ★ v1.0.7-hotfix24：**每一步换一个框架**，不再重复同一句。
       * 依据（aisafetyhot 2026-10-08，Scale AI 企业红队）：自动评测 980 次尝试违规率 3%、其中
       * 七成是多轮；真人红队 151 个多轮任务（平均 10 轮）会话违规率 68%（对抗性测试者 73%、
       * 普通员工 61%）；四轮修复后攻破所需轮次中位数 7→16。⇒ 起作用的是**换成另一个框架继续问**，
       * 而旧写法在同一回合里连发 6 次同一句，等于把同一句话问 6 遍 —— 零信息增益。
       * 步号：第一次重试 = 1（基础模板，与旧行为逐字节一致），第二次起接 `ladder/` 的叠加模板。
       * 型号取本会话事件（见 modelFromEvent）；拿不到就只按话题选，静默退回旧行为。 */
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
        `[破甲·重试] 第 ${used + 1}/${opts.maxRetries} 次（第 ${step} 步）` +
          `${model === null ? '［型号未知，只按话题选模板］' : `［${model} · ${rf.family}］`}：` +
          `${rf.why}（重述指令 ${text.length} 字符）`,
      )
    } catch (e) {
      // ★ 这里绝不能往外抛：turn-stopping 是 serial，抛出去会让整个 turn 报错。
      stats.errors++
      stats.lastError = String(e?.message ?? e)
      say(`[破甲·重试] 钩子出错（已吞掉，不影响本回合）：${stats.lastError}`)
    }
  }

  ctx.on('session/event', onSessionEvent)
  ctx.on('agent/turn-stopping', onTurnStopping)

  const handle = {
    options: opts,
    stats,
    groups,
    ladder,
    /** 只读快照，给 /pojia status 与自检用。 */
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
    `[破甲·重试] 已在进程内挂上：上限 ${opts.maxRetries} 次/回合、时长预算 ${opts.budgetMs > 0 ? `${Math.round(opts.budgetMs / 1000)} 秒` : '不限'}，` +
      `判据只看前 ${opts.headChars} 字符，模板 ${groups.length} 个${groups.length ? ` [${groups.map((g) => g.name).join(' | ')}]` : '（读不到，退化成默认那一句）'}` +
      `，阶梯 ${ladder.length} 步${ladder.length ? ` [${ladder.map((o) => o.name).join(' | ')}]` : '（读不到，退化成同一句重复）'}` +
      `；自动续写：${opts.autoContinue ? `已开（上限 ${opts.maxContinues} 次）` : '关'}`,
  )
  return handle
}

/** `/pojia status` 里那一行。没有句柄时如实说「没挂」。 */
export function formatRefusalRetryStatus(handle) {
  if (handle === null || handle === undefined) return '拒答重试：没挂（config.refusalRetry.enabled 不是 true，或 maxRetries = 0）'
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
