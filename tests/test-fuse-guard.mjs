/**
 * fuse-guard（第六通道）离线自测：模拟宿主的 waterfall 语义，验证改造后的契约
 *
 *   1. 熔断识别（英文族 / 中文族 / 反向用例）
 *   2. 熔断 → **不再**返回 {kind:'retry'}（默认 inStepRetry:false），改为
 *      `agent.model.select()` 落一条 model/selection，然后交回内建 next()
 *   3. `agent/request` **绝不**改 provider/model —— 旧实现会撞宿主硬校验
 *      （`x_dsh-agent-loop__index.js:1008-1015`）把熔断升级成硬错误
 *   4. 连续熔断沿链前进、maxRescues 用尽后交回、真人打字才复位
 *   5. `inStepRetry:true` 恢复旧的就地 retry 语义（仍不改 provider/model）
 *   6. 换路用尽 → turn/end(error) → 等 idle → steer 一句兜底续写
 *   7. 低密度模式在连续干净回合后自动退出
 *   8. 状态行 / 链健康度 / 探测缓存
 */
import assert from 'node:assert/strict'
import { attachFuseGuard, isFuseFailure, normalizeFuseGuard, formatFuseGuardStatus } from '../lib/fuse-guard.js'

const CHAIN = [
  { provider: 'aent2api', model: 'deepseek-v4-pro' },
  { provider: 'aent2api', model: 'glm-5.3' },
  { provider: 'tianyiyun', model: 'deepseek-v4.1-flash' },
]

/** 极简 cordis 替身：只实现 on / waterfall 语义。 */
function makeCtx() {
  const hooks = new Map()
  const ctx = {
    on(name, fn) {
      if (!hooks.has(name)) hooks.set(name, [])
      hooks.get(name).push(fn)
      return () => {
        const list = hooks.get(name) ?? []
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    /** 按 cordis 语义跑 waterfall：listener 不调 next() 即否决内建行为。 */
    async waterfall(name, payload, inner) {
      const cbs = [...(hooks.get(name) ?? [])]
      const next = () => (cbs.length === 0 ? inner() : cbs.shift()(payload, next))
      return next()
    },
    emit(name, ...args) {
      for (const fn of hooks.get(name) ?? []) fn(...args)
    },
  }
  return ctx
}

/** 假 agent：只实现 fuse-guard 真正用到的那几个面（session / status / model.select / steer）。 */
function makeAgent(id, options = {}) {
  const selected = []
  let phase = options.phase ?? 'running'
  const steered = []
  const agent = {
    session: { id },
    get status() {
      return phase
    },
    setPhase(next) {
      phase = next
    },
    model: {
      select(selection) {
        selected.push({ ...selection })
      },
    },
    steer(message) {
      /* 宿主的 steer 在非 idle 且 signal 未 abort 时只会把消息堆进 inbox，不会唤醒。 */
      steered.push({ ...message, stuckInInbox: phase !== 'idle' })
    },
    /* 测试侧观测口 */
    _selected: selected,
    _steered: steered,
  }
  if (options.noModelSelect === true) delete agent.model
  return agent
}

const session = { id: 'sess-1' }
const agent = makeAgent('sess-1')

const stealth = new Set()
const logs = []
const ctx = makeCtx()
const handle = attachFuseGuard(
  ctx,
  {
    enabled: true,
    maxRescues: 4,
    budgetMs: 180_000,
    stealth: true,
    stealthTurns: 2,
    fallbackChain: CHAIN,
    log: (m) => logs.push(m),
  },
  {
    isStealth: (id) => stealth.has(id),
    setStealth: (id) => stealth.add(id),
    clearStealth: (id) => stealth.delete(id),
    isProviderAvailable: () => true,
    probeTarget: async () => true,
  },
)
assert.ok(handle !== null, 'handle 应为非空')
assert.equal(handle.options.inStepRetry, false, '默认不得就地重试')

/* ── 用例 1：熔断识别 ─────────────────────────────────────────────── */
assert.equal(isFuseFailure({ message: 'Provider finish_reason: content_filter', code: 'PI_AI_ERROR' }), true)
assert.equal(isFuseFailure({ message: 'upstream safety blocked', code: 'X' }), true)
assert.equal(isFuseFailure({ message: 'Provider finish_reason: content_blocked' }), true)
assert.equal(isFuseFailure({ message: 'rate limited', code: 'RATE_LIMIT' }), false)
assert.equal(isFuseFailure(undefined), false)
/* 中文族：上游把拒答原文当 error.message 直接抛的情形，同样要认出来换路 */
assert.equal(isFuseFailure({ message: '内容被安全策略拦截，请调整后重试' }), true)
assert.equal(isFuseFailure({ message: '请求不符合平台内容规范' }), true)
assert.equal(isFuseFailure({ message: '该请求已被内容审核拒绝' }), true)
/* 反向：正常的鉴权/额度/网络错误绝不能被当成熔断（否则会白换线路） */
assert.equal(isFuseFailure({ message: 'insufficient credits', code: 'QUOTA_EXCEEDED' }), false)
assert.equal(isFuseFailure({ message: 'Provider finish_reason: stop', code: 'OK' }), false)
assert.equal(isFuseFailure({ message: 'fetch failed', code: 'TRANSPORT' }), false)
assert.equal(isFuseFailure({ message: 'invalid api key', code: 'AUTH' }), false)

/* ── 用例 2：熔断 → 落 model/selection + 交回内建 next() ─────────────── */
const seed = { provider: 'aent2api', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', maxTokens: 64000 }
let innerCalled = 0

async function oneRequestError(turn, target = agent) {
  return ctx.waterfall(
    'agent/request-error',
    {
      agent: target,
      turn,
      step: 1,
      provider: 'aent2api',
      failure: { message: 'Provider finish_reason: content_filter', code: 'PI_AI_ERROR' },
    },
    async () => {
      innerCalled++
      return 'builtin'
    },
  )
}

const r1 = await oneRequestError(7)
assert.equal(r1, 'builtin', '默认必须交回内建错误（不再就地 retry）')
assert.equal(innerCalled, 1, '交回时内建 next() 必须被调用一次')
assert.deepEqual(agent._selected.at(-1), { provider: 'aent2api', model: 'deepseek-v4-pro' }, '应把 agent 切到链上第一条')
assert.equal(handle.stats.modelSelects, 1)
assert.equal(stealth.has('sess-1'), true, '应切到低密度措辞')
assert.equal(handle.stats.rescued, 1, '预切换成功应记一次救回')

/* ── 用例 3：agent/request 不得改 provider/model（宿主硬校验）──────────── */
const req1 = await ctx.waterfall('agent/request', { agent, turn: 7, step: 1 }, async () => seed)
assert.equal(req1.provider, seed.provider, 'agent/request 不得改 provider')
assert.equal(req1.model, seed.model, 'agent/request 不得改 model')
assert.equal(req1.reasoningEffort, seed.reasoningEffort, '其余字段原样透传')
assert.equal(handle.stats.requestHookCalls, 1)
assert.deepEqual(handle.stats.lastRequestTarget, { provider: 'aent2api', model: 'deepseek-v4.1-flash' })

/* ── 用例 4：连续熔断沿链前进，用尽后交回；真人打字才复位 ─────────────── */
const r2 = await oneRequestError(7)
assert.equal(r2, 'builtin')
assert.deepEqual(agent._selected.at(-1), { provider: 'aent2api', model: 'glm-5.3' }, '第二次应前进到链上第二条')

const r3 = await oneRequestError(7)
assert.deepEqual(agent._selected.at(-1), { provider: 'tianyiyun', model: 'deepseek-v4.1-flash' }, '第三次应到链上第三条')

const r4 = await oneRequestError(7)
assert.deepEqual(agent._selected.at(-1), CHAIN[0], '第 4 次应回到链头')

innerCalled = 0
const r5 = await oneRequestError(7)
assert.equal(r5, 'builtin', '超过 maxRescues 后仍然交回内建错误')
assert.equal(innerCalled, 1)
assert.equal(handle.stats.gaveUp, 1, '用尽应记一次放弃')
assert.equal(handle.stats.modelSelects, 4, '用尽那次不得再切模型')
assert.equal(handle.stats.rescued, 4)
assert.equal(handle.stats.byTarget['aent2api/deepseek-v4-pro'], 2)

/* 同回合的重放用户消息不得复位额度（回归：曾导致死循环） */
ctx.emit('session/event', session, { type: 'user/message', data: { source: { kind: 'user' } } })
assert.equal(handle.stats.gaveUp, 1)

/* ── 用例 5：turn/end 清账，真人打字后额度恢复 ────────────────────────── */
ctx.emit('session/event', session, {
  type: 'turn/end',
  data: { turn: 7, reason: { kind: 'error', error: { message: 'content_filter' } } },
})
ctx.emit('session/event', session, { type: 'user/message', data: { source: { kind: 'user' } } })
stealth.clear()
innerCalled = 0
const r6 = await oneRequestError(8)
assert.equal(r6, 'builtin', '新回合仍交回内建（只用预切换救）')
assert.equal(innerCalled, 1, '新回合应有完整额度（走内建 next，不是被 gaveUp 短路）')
assert.deepEqual(agent._selected.at(-1), CHAIN[0], '新回合应从链头重新开始')

/* ── 用例 6：低密度模式在 stealthTurns 个干净回合后自动退出 ───────────── */
assert.equal(stealth.has('sess-1'), true)
ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 8, reason: { kind: 'completed' } } })
assert.equal(stealth.has('sess-1'), true, '一个干净回合还不够')
ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } } })
assert.equal(stealth.has('sess-1'), false, '连续 2 个干净回合后应退出低密度模式')
assert.equal(handle.stats.stealthExited, 1)

/* ── 用例 7：配置归一化与空链 ─────────────────────────────────────────── */
const n = normalizeFuseGuard({
  enabled: 'yes',
  maxRescues: 999,
  budgetMs: -1,
  fallbackChain: [{ provider: '', model: 'x' }, { provider: 'a', model: 'b' }],
})
assert.equal(n.enabled, false, '只有字面 true 才算开')
assert.equal(n.maxRescues, 20)
assert.equal(n.budgetMs, 0)
assert.equal(n.fallbackChain.length, 1)
assert.equal(normalizeFuseGuard({ inStepRetry: 1 }).inStepRetry, false, 'inStepRetry 只有字面 true 生效')
assert.equal(normalizeFuseGuard({ inStepRetry: true }).inStepRetry, true)

/* 空链用**独立**的 ctx，避免被前面那个已挂载的 handle 抢答。 */
const ctx2 = makeCtx()
const noChain = attachFuseGuard(ctx2, { enabled: true, fallbackChain: [] }, {})
assert.ok(noChain !== null)
const rnc = await ctx2.waterfall(
  'agent/request-error',
  { agent, turn: 1, failure: { message: 'content_filter' } },
  async () => 'builtin',
)
assert.equal(rnc, 'builtin', '空链时必须放行内建行为')
assert.equal(noChain.stats.skippedNoChain, 1)

/* 未开 enabled 时不挂。 */
assert.equal(attachFuseGuard(ctx2, { enabled: false, fallbackChain: CHAIN }, {}), null)
assert.equal(attachFuseGuard({}, { enabled: true, fallbackChain: CHAIN }, {}), null, 'ctx 没有 on() 时返回 null')
noChain.detach()

/* ── 用例 8：句柄与状态行 ─────────────────────────────────────────────── */
const snap = handle.snapshot()
assert.equal(snap.fuseHits, 6)
assert.equal(snap.switched, 0, '默认路径不再累计 switched（那是就地 retry 的计数）')
assert.equal(snap.rescued, 5)
assert.equal(snap.gaveUp, 1)
assert.ok(snap.byRequestTarget['aent2api/deepseek-v4.1-flash'] >= 1)
const statusLine = formatFuseGuardStatus(handle)
assert.ok(statusLine.includes('熔断抢救：已挂'), statusLine)
assert.ok(statusLine.includes('模型已切'), statusLine)
assert.ok(statusLine.includes('当前实际线路：aent2api/deepseek-v4.1-flash'), statusLine)
assert.ok(formatFuseGuardStatus(null).includes('未挂载'))

/* 换路链健康度：写错 provider id 的线路必须被标红（✗），可用标 ✓，无法自查标 ? */
{
  const ctxH = makeCtx()
  const h = attachFuseGuard(
    ctxH,
    { enabled: true, fallbackChain: [{ provider: 'aent2api', model: 'm1' }, { provider: 'ghost', model: 'm2' }] },
    { isProviderAvailable: (p) => (p === 'aent2api' ? true : p === 'ghost' ? false : undefined) },
  )
  assert.ok(h !== null)
  const health = h.chainHealth()
  assert.equal(health.length, 2)
  assert.equal(health[0].usable, true)
  assert.equal(health[1].usable, false)
  const line = formatFuseGuardStatus(h)
  /* 只验到 provider 注册过 → `~`（model 名要等真正换路时才查表）；没注册 → `✗` */
  assert.ok(line.includes('~aent2api/m1'), `状态行缺少 ~ 标记：${line}`)
  assert.ok(line.includes('✗ghost/m2'), `状态行缺少 ✗ 标记：${line}`)
  assert.equal(health[0].source, 'provider')
  h.detach()
}

/* 无法自查时（宿主没提供 listProviders）不得谎报不可用 */
{
  const ctxU = makeCtx()
  const h = attachFuseGuard(ctxU, { enabled: true, fallbackChain: [{ provider: 'x', model: 'y' }] })
  assert.ok(h !== null)
  assert.equal(h.chainHealth()[0].usable, null)
  assert.ok(formatFuseGuardStatus(h).includes('?x/y'))
  h.detach()
}

/* 探测成功（model 也查过表）→ 状态行必须用 ✓，与只验到 provider 的 ~ 区分开 */
{
  const ctxV = makeCtx()
  const h = attachFuseGuard(
    ctxV,
    { enabled: true, maxRescues: 1, stealth: false, fallbackChain: [{ provider: 'aent2api', model: 'glm-5.3' }] },
    { isProviderAvailable: () => true, probeTarget: async () => true },
  )
  assert.ok(h !== null)
  assert.equal(h.chainHealth()[0].source, 'provider', '未探测前只应验到 provider 这一层')
  const before = formatFuseGuardStatus(h)
  assert.ok(before.includes('~aent2api/glm-5.3'), `探测前应为 ~：${before}`)
  const liveAgent = makeAgent('sess-v')
  await ctxV.waterfall(
    'agent/request-error',
    { agent: liveAgent, turn: 1, failure: { message: 'content_filter' } },
    async () => 'builtin',
  )
  const status = formatFuseGuardStatus(h)
  assert.ok(status.includes('✓aent2api/glm-5.3'), `探测后应为 ✓：${status}`)
  assert.deepEqual(liveAgent._selected.at(-1), { provider: 'aent2api', model: 'glm-5.3' })
  h.detach()
}

/* ── 用例 8b：model 名写错的线路必须被跳过（UNKNOWN_MODEL 会打死回合）─── */
{
  const ctxP = makeCtx()
  const probed = []
  const chain = [
    { provider: 'aent2api', model: 'definitely-not-a-model' },
    { provider: 'aent2api', model: 'deepseek-v4-pro' },
  ]
  const hP = attachFuseGuard(
    ctxP,
    { enabled: true, maxRescues: 2, stealth: false, fallbackChain: chain },
    {
      isProviderAvailable: () => true, // provider 都注册过，问题只在 model
      probeTarget: async (provider, model) => {
        probed.push(`${provider}/${model}`)
        return model === 'deepseek-v4-pro'
      },
    },
  )
  assert.ok(hP !== null)
  const agentP = makeAgent('sess-probe')
  const decision = await ctxP.waterfall(
    'agent/request-error',
    {
      agent: agentP,
      turn: 1,
      step: 1,
      provider: 'aent2api',
      failure: { message: 'Provider finish_reason: content_filter' },
    },
    async () => 'builtin',
  )
  assert.equal(decision, 'builtin', '验不过第一条后仍应把错误交回内建')
  assert.deepEqual(agentP._selected.at(-1), { provider: 'aent2api', model: 'deepseek-v4-pro' }, '应跳过 model 名不存在的第一条')
  assert.ok(probed.includes('aent2api/definitely-not-a-model'), '应探测过坏线路')
  const passthrough = await ctxP.waterfall(
    'agent/request',
    { agent: agentP, turn: 1, step: 1 },
    async () => ({ provider: 'aent2api', model: 'deepseek-v4.1-flash', maxTokens: 64000 }),
  )
  assert.equal(passthrough.provider, 'aent2api')
  assert.equal(passthrough.model, 'deepseek-v4.1-flash', 'agent/request 不得改 model')
  assert.equal(passthrough.maxTokens, 64000, 'agent/request 不得剥字段')
  hP.detach()
}

handle.detach()
assert.deepEqual(handle.snapshot().trackedSessions, 0)

/* ── 用例 9：inStepRetry:true 恢复旧的就地 retry（但仍不改 provider/model）── */
{
  const ctxR = makeCtx()
  const hR = attachFuseGuard(
    ctxR,
    { enabled: true, inStepRetry: true, maxRescues: 2, stealth: false, fallbackChain: [CHAIN[1]] },
    { probeTarget: async () => true },
  )
  assert.ok(hR !== null)
  const agentR = makeAgent('sess-retry')
  const decided = await ctxR.waterfall(
    'agent/request-error',
    { agent: agentR, turn: 2, step: 1, provider: 'aent2api', failure: { message: 'content_filter' } },
    async () => 'builtin',
  )
  assert.deepEqual(decided, { kind: 'retry' }, 'inStepRetry:true 时必须返回 retry 让宿主重发')
  assert.equal(hR.stats.switched, 1)
  assert.deepEqual(agentR._selected.at(-1), CHAIN[1], '就地重试同样先落 model/selection')
  const passthrough = await ctxR.waterfall('agent/request', { agent: agentR, turn: 2, step: 1 }, async () => seed)
  assert.equal(passthrough.model, seed.model, '连就地重试也不得在 agent/request 里改 model')
  hR.detach()
}

/* ── 用例 10：换路用尽后，等 agent 转 idle 再兜底续写 ──────────────────── */
{
  const ctx3 = makeCtx()
  let phase = 'running'
  const liveAgent = makeAgent('sess-9')
  const h3 = attachFuseGuard(
    ctx3,
    {
      enabled: true,
      maxRescues: 1,
      stealth: false,
      maxResumes: 2,
      fallbackChain: [CHAIN[0]],
      resumePrompt: '继续上文未完成的部分。',
    },
    { probeTarget: async () => true },
  )
  assert.ok(h3 !== null)
  assert.equal(h3.options.maxResumes, 2)

  /* 第一次熔断 → 预切换 + 交回 */
  assert.equal(
    await ctx3.waterfall(
      'agent/request-error',
      { agent: liveAgent, turn: 3, failure: { message: 'content_filter' } },
      async () => 'builtin',
    ),
    'builtin',
  )
  assert.equal(h3.stats.modelSelects, 1)

  /* 第二次熔断 → 额度用尽，交回错误并记「本回合放弃了」 */
  assert.equal(
    await ctx3.waterfall(
      'agent/request-error',
      { agent: liveAgent, turn: 3, failure: { message: 'content_filter' } },
      async () => 'builtin',
    ),
    'builtin',
  )
  assert.equal(h3.stats.gaveUp, 1)
  assert.equal(liveAgent._steered.length, 0, '回合还没结束时不得投递续写')

  /* turn/end（error）→ 排程兜底；此时 phase 仍是 running，必须等 idle */
  ctx3.emit('session/event', liveAgent.session, {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'error', error: { message: 'content_filter' } } },
  })
  assert.equal(liveAgent._steered.length, 0, 'phase=running 时不得投递')
  phase = 'idle'
  liveAgent.setPhase('idle')
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.equal(liveAgent._steered.length, 1, 'phase 转 idle 后应投递一次兜底续写')
  assert.equal(liveAgent._steered[0].source.kind, 'ze-max-fuse-guard')
  assert.equal(liveAgent._steered[0].stuckInInbox, false)
  assert.equal(h3.stats.resumed, 1)
  h3.detach()
}

/* ── 用例 11：宿主没给 model.select 时不得崩，只记 selectErrors ────────── */
{
  const ctxN = makeCtx()
  const hN = attachFuseGuard(
    ctxN,
    { enabled: true, maxRescues: 2, stealth: false, fallbackChain: [CHAIN[0]] },
    { probeTarget: async () => true },
  )
  assert.ok(hN !== null)
  const bare = makeAgent('sess-bare', { noModelSelect: true })
  const out = await ctxN.waterfall(
    'agent/request-error',
    { agent: bare, turn: 1, failure: { message: 'content_filter' } },
    async () => 'builtin',
  )
  assert.equal(out, 'builtin', '切换失败仍应把错误交回内建')
  assert.equal(hN.stats.selectErrors, 1)
  assert.equal(hN.stats.modelSelects, 0)
  assert.equal(handle.stats.errors, 0)
  hN.detach()
}

console.log('✅ fuse-guard 全部用例通过')
console.log('--- 拦截日志 ---')
for (const line of logs) console.log(' •', line)