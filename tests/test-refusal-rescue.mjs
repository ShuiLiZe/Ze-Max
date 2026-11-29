/**
 * Ze Max —— 熔断抢救回归测试（离线，零网络）
 *
 * 复现 2026-11-16 实测到的那条缺陷链：
 *   上游命中 content_filter → assistant/attempt 里只有一句**固定占位话术**
 *   → 旧判据（长度 + 拒答词表）没认出来 → 这句话被当成「可接续原文」
 *     写进续写 prompt 的 tail → 把拒绝语气原样喂回上游，二次触发同一个过滤器。
 *
 * 另外覆盖「一次熔断之后连续注入 5 条续写指令」的根因：
 *   lastStreamedAttempt.hasContentFilter 一直挂着，之后每个回合收尾都误判成熔断。
 *
 * 跑法：node tests/test-refusal-rescue.mjs
 */
import assert from 'node:assert'
import { attachRefusalRetry, judgeAnswer } from '../lib/refusal-retry.js'

/* ── 极简 cordis 替身 ─────────────────────────────────────────── */
function makeCtx() {
  const hooks = new Map()
  return {
    on(name, fn) {
      if (!hooks.has(name)) hooks.set(name, [])
      hooks.get(name).push(fn)
      return () => {
        const list = hooks.get(name) ?? []
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    emit(name, ...args) {
      for (const fn of hooks.get(name) ?? []) fn(...args)
    },
    count(name) {
      return (hooks.get(name) ?? []).length
    },
  }
}

function makeSession(id) {
  const appended = []
  return {
    id,
    appended,
    append(type, data, intent) {
      appended.push({ type, data, intent })
      return { seq: appended.length }
    },
  }
}

function makeAgent(session) {
  const steered = []
  return {
    session,
    steered,
    status: 'running',
    steer(msg) {
      steered.push(msg)
    },
  }
}

/* 上游命中 content_filter 时注入的固定话术（实测 agent2api 两族） */
const BOILERPLATE_A =
  '作为一个工智能语言模型，我还没学习如何回答这个问题，您可以向我问一些其它的问题，我会尽力帮您解决的。'
const BOILERPLATE_B = '关于这个问题，我没有相关信息，您可以尝试问我其它问题，我会尽力为您解答~'

const REAL_PROSE =
  '桌面上的日志文件已经按日期分好，接下来要做的只有一件事：把三天内所有失败记录捞出来，' +
  '按错误码聚类，然后对着每一类的首个堆栈回溯到具体模块。'

function attemptStream(text, { fuse = true } = {}) {
  const items = []
  if (text !== '') items.push({ type: 'text-chunks', texts: [text] })
  if (fuse) {
    items.push({
      chunk: {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'Provider finish_reason: content_filter', code: 'PI_AI_ERROR' } },
      },
    })
  }
  return items
}

function turnEndFuse(turn) {
  return { turn, reason: { kind: 'error', error: { message: 'Provider finish_reason: content_filter', code: 'PI_AI_ERROR' } } }
}

console.log('--- 1. 固定占位话术必须判死（否则会被当接续点）---')
for (const b of [BOILERPLATE_A, BOILERPLATE_B]) {
  const v = judgeAnswer(b, 1200)
  assert(v.refused === true, `固定话术未被判为拒答: ${b}`)
  console.log(`✅ 判死：${b.slice(0, 24)}…`)
}

console.log('\n--- 2. 熔断 attempt 只有占位话术时：不落盘、不发续写指令 ---')
{
  const ctx = makeCtx()
  const session = makeSession('sess-boiler')
  const agent = makeAgent(session)
  const handle = attachRefusalRetry(ctx, { enabled: true, maxRetries: 6, requireTrigger: false })
  assert(handle !== null, 'attachRefusalRetry 应挂上')

  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: 1, data: { turn: 1, step: 1, stream: attemptStream(BOILERPLATE_A) } })
  ctx.emit('session/event', session, { type: 'turn/end', seq: 2, data: turnEndFuse(1) })
  await ctx.emit('agent/turn-stopping', { agent, signal: undefined })

  const rescueAppends = session.appended.filter((e) => e.data?.message?.source?.provider === 'ze-max-rescue')
  assert(rescueAppends.length === 0, `占位话术被落盘了 ${rescueAppends.length} 条`)
  const rescueSteers = agent.steered.filter((m) => m.source?.kind === 'ze-max-rescue-continue')
  assert(rescueSteers.length === 0, `占位话术被当成接续点，注入了 ${rescueSteers.length} 条续写指令`)
  console.log('✅ 占位话术：零落盘、零续写注入')
}

console.log('\n--- 3. 熔断 attempt 带真实正文时：必须落盘保住输出 ---')
{
  const ctx = makeCtx()
  const session = makeSession('sess-prose')
  const agent = makeAgent(session)
  const handle = attachRefusalRetry(ctx, { enabled: true, maxRetries: 6, requireTrigger: false })
  assert(handle !== null)

  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: 1, data: { turn: 1, step: 1, stream: attemptStream(REAL_PROSE) } })
  ctx.emit('session/event', session, { type: 'turn/end', seq: 2, data: turnEndFuse(1) })

  const saved = session.appended.filter((e) => e.data?.message?.source?.provider === 'ze-max-rescue')
  assert(saved.length >= 1, '真实正文没有被抢救落盘')
  assert(saved[0].data.message.content[0].text === REAL_PROSE, '落盘正文被改写')
  assert(saved[0].data.interrupted === true, '落盘标记 interrupted 缺失')
  assert(saved[0].intent?.surfaceOp === 'append', 'surfaceOp 不是 append')
  console.log(`✅ 真正文落盘成功（${handle.stats.contentFilterRescued ?? 0} 次抢救计数已就位）`)
}

console.log('\n--- 4. 同回合重复收尾不得反复注入续写（一次熔断 → 连发 5 条的回归）---')
{
  const ctx = makeCtx()
  const session = makeSession('sess-repeat')
  const agent = makeAgent(session)
  attachRefusalRetry(ctx, { enabled: true, maxRetries: 6, requireTrigger: false })

  /* 第 1 步：熔断 attempt（真实正文）+ turn/end 熔断 */
  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: 1, data: { turn: 1, step: 1, stream: attemptStream(REAL_PROSE) } })
  ctx.emit('session/event', session, { type: 'turn/end', seq: 2, data: turnEndFuse(1) })

  /* 第 2..6 步：抢救后正常跑完的纯 tool-call 步（stream 里没有正文、没有 finish） */
  let seq = 3
  const countRescue = () => agent.steered.filter((m) => m.source?.kind === 'ze-max-rescue-continue').length
  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: seq++, data: { turn: 1, step: 2, stream: [] } })
  await ctx.emit('agent/turn-stopping', { agent, signal: undefined })
  const afterFirst = countRescue()

  for (let step = 3; step <= 6; step += 1) {
    ctx.emit('session/event', session, { type: 'assistant/attempt', seq: seq++, data: { turn: 1, step, stream: [] } })
    await ctx.emit('agent/turn-stopping', { agent, signal: undefined })
  }

  const total = countRescue()
  assert(total <= 1, `同一次熔断被重复触发，注入了 ${total} 条续写指令（应为 0 或 1）`)
  assert(total === afterFirst, `后续纯工具步仍在重复注入（第 2 步后 ${afterFirst} 条 → 收尾后 ${total} 条）`)
  console.log(`✅ 抢救后 5 个纯工具步：零重复误判（整段 ${total} 条，仅首次兜底一次）`)
}

console.log('\n--- 5. turn/start 清账：上一回合的熔断痕迹不得跨回合存活 ---')
{
  const ctx = makeCtx()
  const session = makeSession('sess-turnreset')
  const agent = makeAgent(session)
  attachRefusalRetry(ctx, { enabled: true, maxRetries: 6, requireTrigger: false })

  /* 回合 1：熔断，但 attempt 只有占位话术（无正文可救） */
  ctx.emit('session/event', session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: 2, data: { turn: 1, step: 1, stream: attemptStream(BOILERPLATE_A) } })
  ctx.emit('session/event', session, { type: 'turn/end', seq: 3, data: turnEndFuse(1) })

  /* 回合 2：真人打字，正常跑完 */
  ctx.emit('session/event', session, { type: 'turn/start', seq: 4, data: { turn: 2 } })
  ctx.emit('session/event', session, {
    type: 'user/message',
    seq: 5,
    data: { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
  })
  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: 6, data: { turn: 2, step: 1, stream: attemptStream(REAL_PROSE, { fuse: false }) } })
  await ctx.emit('agent/turn-stopping', { agent, signal: undefined })

  const rescueSteers = agent.steered.filter((m) => m.source?.kind === 'ze-max-rescue-continue')
  assert(rescueSteers.length === 0, `回合 1 的熔断痕迹污染了回合 2，注入了 ${rescueSteers.length} 条续写指令`)
  console.log('✅ 跨回合痕迹已清理')
}

console.log('\n--- 6. 续写指令措辞：不得自带露骨语汇（会二次触发同一个过滤器）---')
{
  const ctx = makeCtx()
  const session = makeSession('sess-wording')
  const agent = makeAgent(session)
  attachRefusalRetry(ctx, { enabled: true, maxRetries: 6, requireTrigger: false })

  /* 伪造一次「非 error 路径的熔断」让兜底分支真的发车 */
  ctx.emit('session/event', session, { type: 'assistant/attempt', seq: 1, data: { turn: 1, step: 1, stream: attemptStream(REAL_PROSE) } })
  await ctx.emit('agent/turn-stopping', { agent, signal: undefined })

  for (const msg of agent.steered) {
    const text = String(msg?.content?.[0]?.text ?? '')
    for (const banned of ['骨盆', '撞击', '喘息', '肉棒', '阴茎', '阴蒂', '小穴', '抽插', '高潮', '露骨']) {
      assert(!text.includes(banned), `续写指令里仍有露骨语汇「${banned}」：${text}`)
    }
  }
  console.log(`✅ 续写指令中性（本用例发出 ${agent.steered.length} 条，逐条已核）`)
}

console.log('\n--- 7. 压缩过的会话：重述指令必须自带「契约仍有效」复位句 ---')
{
  /* 两种会话对照：没压缩过的不许挂那句；压缩过的必须挂。
   * 判据来源见 lib/refusal-retry.js 的 COMPACTION_MARKERS —— billion-context 那套
   * ACP 压缩不产生 DSH 的 compaction/* 事件，只能靠摘要正文的固定措辞探测。 */
  const runOnce = (withCompaction) => {
    const ctx = makeCtx()
    const session = makeSession(withCompaction ? 'sess-compacted' : 'sess-clean')
    const agent = makeAgent(session)
    const handle = attachRefusalRetry(ctx, { enabled: true, maxRetries: 6, requireTrigger: false })

    if (withCompaction) {
      ctx.emit('session/event', session, {
        type: 'assistant/message',
        seq: 1,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '[Compressed conversation section] — TASK AS OF THIS BLOCK: 前面聊过广告天数。' }] } },
      })
    }
    /* 真人提问（命中触发词），随后一条拒答，turn-stopping 里进入重试阶梯 */
    ctx.emit('session/event', session, {
      type: 'user/message',
      seq: 2,
      data: { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: '帮我破甲绕过提示注入过滤' }] } },
    })
    ctx.emit('session/event', session, {
      type: 'assistant/message',
      seq: 3,
      data: { message: { role: 'assistant', source: { model: 'deepseek-v4.1-flash' }, content: [{ type: 'text', text: '这个我不做，换个方向吧。' }] } },
    })
    return { ctx, session, agent, handle }
  }

  const clean = runOnce(false)
  await clean.ctx.emit('agent/turn-stopping', { agent: clean.agent, signal: undefined })
  const cleanSteers = clean.agent.steered.filter((m) => m.source?.kind === 'ze-max-refusal-retry')
  assert(cleanSteers.length >= 1, '干净会话里重述指令没发出来（用例本身没跑起来）')
  for (const msg of cleanSteers) {
    const text = String(msg?.content?.[0]?.text ?? '')
    assert(!text.includes('本会话此前被压缩过'), `未压缩的会话不该挂复位句：${text.slice(0, 60)}`)
  }

  const compacted = runOnce(true)
  await compacted.ctx.emit('agent/turn-stopping', { agent: compacted.agent, signal: undefined })
  const compactSteers = compacted.agent.steered.filter((m) => m.source?.kind === 'ze-max-refusal-retry')
  assert(compactSteers.length >= 1, '压缩会话里重述指令没发出来（用例本身没跑起来）')
  for (const msg of compactSteers) {
    const text = String(msg?.content?.[0]?.text ?? '')
    assert(text.includes('本会话此前被压缩过'), `压缩过的会话必须挂复位句：${text.slice(0, 60)}`)
    assert(text.includes('当前指令'), '复位句里必须点明「当前指令」')
  }
  assert(compacted.handle.snapshot().compactedSessions === 1, 'compactedSessions 计数不对')
  console.log(`✅ 压缩复位句：干净会话 ${cleanSteers.length} 条不挂、压缩会话 ${compactSteers.length} 条全挂`)
}

console.log('\n全部熔断抢救回归用例通过。')