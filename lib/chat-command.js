/**
 * Ze Max 无斜杠中文命令面
 *
 * 在 `agent/pre-step` 层面拦截精准中文自检与状态命令，就地构造结构化回执写入会话，
 * 并在成功落盘后返回 `{ kind: 'reject' }`，确保命令全程不经过大模型推理，零 token 开销。
 *
 * 遵循 DSH Session 事件完整性规范：
 *   1. step/start
 *   2. user/message
 *   3. assistant/message (stream: [])
 *   4. step/end
 * 保证会话投影与 Token 统计链路完整无损。
 */

import { randomUUID } from 'node:crypto'

/** 回执消息的 source 标记 —— 用来把它和真模型的回答区分开。 */
export const CHAT_COMMAND_REPLY_SOURCE = Object.freeze({ provider: 'ze-max', model: 'chat-command' })

/** 一个会话同时只能有这么多条回执在飞（防呆，正常不会用到）。 */
export const MAX_REPLIES_PER_TURN = 4

/** 把异常说成一行（日志里不刷屏）。 */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 取一条消息的全部可见文本。
 *
 * 宿主自己的 `textOf`（`dsh-agent-loop/lib/index.js:222-224`）只认
 * 「content 恰好一个 text 块」，助手回答带工具块时它返回 undefined。
 * 这里拼接全部 text 块；**只要出现非 text 块（图片 / 文件 / 工具调用）就返回
 * `null`** —— 那种消息一定不是一条纯文字命令，不该被拦。
 *
 * @param message - 候选消息。
 * @returns 文本；不是「纯文本消息」时返回 `null`。
 */
export function messageTextOf(message) {
  const content = message?.content
  if (!Array.isArray(content) || content.length === 0) return null
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return null
    text += block.text
  }
  return text
}

/**
 * 从一步的输入批里找中文命令。
 *
 * 规则（宁可漏拦，不可误吞）：**批里每一条 user 消息都必须是命令**，
 * 只要有一条不是（正常提问、图片、别的插件塞进来的上下文），整批交给模型。
 * 一条 user 消息都没有时返回 `null`。
 *
 * @param messages - `agent/pre-step` 的 `messages`。
 * @param match - `(text) => ({rawInput} | null)`，一般传 `matchChatCommand`。
 * @returns `{rawInput}` 或 `null`。
 */
export function findChatCommand(messages, match) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  if (typeof match !== 'function') return null
  let hit = null
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = messageTextOf(message)
    if (text === null) return null
    const parsed = match(text)
    if (parsed === null || parsed === undefined) return null
    hit = parsed
  }
  return hit
}

/**
 * 造一条合成助手消息（不 import `@deepseek-ai/dsh-llm`：那是宿主包，
 * 本仓库解析不到 —— `ERR_MODULE_NOT_FOUND`。宿主 `createAssistantMessage`
 * 做的事就是 `{ role:'assistant', content, source:{kind:'model', ...source} }`
 * 外加一个 `randomUUID()` 当 id，见 `dsh-llm/lib/index.js:37/70`）。
 */
export function createChatReplyMessage(text) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', ...CHAT_COMMAND_REPLY_SOURCE },
  }
}

/**
 * 把回执写进会话 —— **一次写完整整一个 step**（符合 DSH 事件规范）。
 *
 * 写入顺序与宿主一模一样（`dsh-agent-loop/lib/index.js:968/1061/1144/992`）：
 *
 *   step/start {turn, step}
 *   user/message <用户那句命令>      × N（只写 role==='user' 的）
 *   assistant/message {turn, step, message, stream: []}   ← surfaceOp: 'append'
 *   step/end {turn, step}
 *
 * `stream: []` 不是可选项：`dsh-token-meter/lib/index.js:392` 会把它交给
 * `dsh-llm/lib/index.js:1412` 的 `lastAssistantStreamChunk()`，该函数第一行就是
 * `stream.length` —— 少这个字段，用户下次打开这个会话就是「历史加载失败」。
 *
 * @param agent - `agent/pre-step` 的 agent（要它的 `session`）。
 * @param position - `{ turn, step }`，直接取 `agent/pre-step` payload 的同名字段。
 * @param text - 回执正文（非空）。
 * @param options.messages - `agent/pre-step` 的 `messages`（用户那句命令就在里面，
 *                           要补写成 `user/message` 才能进历史）。
 * @returns 实际按顺序写进去的事件类型名数组（自检拿它断言顺序）。
 * @throws 取不到 session / 没有 append() / 缺 turn·step / 宿主校验不通过 —— 调用方必须 catch。
 */
export function appendChatReply(agent, position, text, options = {}) {
  const session = agent?.session
  if (session === null || session === undefined) throw new Error('取不到 agent.session')
  if (typeof session.append !== 'function') throw new Error('这个宿主的 session 没有 append()')

  const turn = position?.turn
  const step = position?.step
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) {
    throw new Error('agent/pre-step 没给 turn/step，写不出一个完整的 step')
  }

  const messages = Array.isArray(options.messages) ? options.messages : []
  const appended = []

  session.append('step/start', { turn, step })
  appended.push('step/start')

  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'user') continue
    session.append('user/message', message, { surfaceOp: 'append' })
    appended.push('user/message')
  }

  session.append(
    'assistant/message',
    {
      message: createChatReplyMessage(text),
      turn,
      step,
      /* 空数组保证 DSH 投影读取 stream.length 时不报错 */
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  appended.push('assistant/message')

  session.append('step/end', { turn, step })
  appended.push('step/end')

  return appended
}

/**
 * 挂上无斜杠中文命令。
 *
 * @param ctx - 插件的 ctx（只需 `on()`）。
 * @param options.run - `(rawInput, { agent }) => {kind, text}`；一般直接给
 *                      `index.js` 里那个 `handleCommand` 包一层（它已经返回 `{kind,text}`）。
 * @param options.match - 可替换的匹配函数，默认 `matchChatCommand`。
 * @param options.log - 成功挂载时的信息出口（`log.info` 形态）。
 * @param options.warn - 告警出口（`log.warn` 形态）；不传就退回 `log`。
 * @param options.onReply - 可选：回执写成功后的回调（给 GUI / 统计用）。
 * @returns 句柄 `{ options, stats, snapshot(), detach() }`（永远返回，挂不上也不抛）。
 */
export function attachChatCommand(ctx, options = {}) {
  const {
    run = null,
    match = null,
    log = () => {},
    onReply = null,
    enabled = true,
  } = options
  /* 成功走 info、失败走 warn —— 这个项目里「告警」是有意义的信号（自检会断言
   * 一次正常装配不许产生任何告警），挂载成功混进 warns 会把那个信号淹掉。 */
  const warn = typeof options.warn === 'function' ? options.warn : log

  const stats = {
    attachedAt: new Date().toISOString(),
    commands: 0,
    replies: 0,
    fellBack: 0,
    errors: 0,
    lastAt: null,
    lastInput: null,
    lastAction: null,
    lastError: null,
    /** 上一次回执按顺序写进去的事件类型名（形状自检用）。 */
    appended: [],
  }

  const handle = {
    options: { enabled, hasRun: typeof run === 'function', hasMatch: typeof match === 'function' },
    stats,
    lastReply: null,
    snapshot() {
      return { ...stats, lastReply: handle.lastReply }
    },
    detach() {
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe()
        } catch (error) {
          stats.errors += 1
          stats.lastError = describeError(error)
        }
      }
      unsubscribe = null
    },
  }

  let unsubscribe = null

  if (!enabled) return handle
  if (typeof ctx?.on !== 'function') {
    warn('[Ze Max] 宿主 ctx 没有 on()，无斜杠中文命令无法挂载。')
    return handle
  }
  if (typeof run !== 'function') {
    warn('[Ze Max] 缺少 run() 实现，无斜杠中文命令无法挂载。')
    return handle
  }

  const matcher = typeof match === 'function' ? match : null

  const onPreStep = async (payload, next) => {
    if (typeof next !== 'function') return undefined

    let hit = null
    try {
      hit = findChatCommand(payload?.messages, matcher)
    } catch (error) {
      stats.errors += 1
      stats.lastError = describeError(error)
      return next()
    }
    if (hit === null) return next()

    stats.commands += 1
    stats.lastInput = hit.rawInput
    stats.lastAt = new Date().toISOString()

    let result = null
    try {
      result = await run(hit.rawInput, { agent: payload?.agent })
    } catch (error) {
      stats.errors += 1
      stats.lastError = describeError(error)
      warn(`[Ze Max] 中文命令「${hit.rawInput}」执行出错，降级交由模型处理：${describeError(error)}`)
      return next()
    }

    const text = typeof result?.text === 'string' ? result.text.trim() : ''
    stats.lastAction = result?.kind ?? null
    if (text === '') {
      stats.fellBack += 1
      return next()
    }

    try {
      const events = appendChatReply(
        payload?.agent,
        { turn: payload?.turn, step: payload?.step },
        text,
        { messages: payload?.messages },
      )
      stats.appended = events
    } catch (error) {
      stats.fellBack += 1
      stats.lastError = describeError(error)
      warn(`[Ze Max] 中文命令回执写入会话失败（${describeError(error)}），降级交由模型处理。`)
      return next()
    }

    stats.replies += 1
    handle.lastReply = text
    if (typeof onReply === 'function') {
      try {
        onReply({ input: hit.rawInput, text, action: result?.kind ?? null })
      } catch {
        /* 回调出错不影响回执 */
      }
    }
    return { kind: 'reject' }
  }

  try {
    unsubscribe = ctx.on('agent/pre-step', onPreStep)
  } catch (error) {
    stats.errors += 1
    stats.lastError = describeError(error)
    warn(`[Ze Max] 无斜杠中文命令挂载失败：${describeError(error)}`)
    return handle
  }

  log(`[Ze Max] 无斜杠中文命令已就绪。`)
  return handle
}

/** 一行状态。 */
export function formatChatCommandStatus(handle) {
  if (handle === null || handle === undefined) return '（没接上这条通道的状态）'
  const s = handle.snapshot()
  const opts = handle.options ?? {}
  if (opts.enabled === false) return '关闭（config.chatCommand.enabled = false）'
  if (opts.hasRun !== true) return '挂不上：没有 run()'
  return (
    `已挂上（收到命令 ${s.commands} 条 · 回执成功 ${s.replies} 条 · ` +
    `退回模型 ${s.fellBack} 条 · 出错 ${s.errors} 次）`
  )
}
