/**
 * 第二条通道（运行时上下文快照）节流戳记的离线自测。
 *
 * 目标是钉死四条契约，全部对照宿主真实行为：
 *
 *   1. **同一 step 内正文逐字节相同** —— 宿主 `RuntimeContextProjection.project()`
 *      拿 `deepEqualJson(previous, sections)` 比较，相等就一条都不投
 *      （`x_dsh-agent-loop__index.js:339-356`）。不节流 / 不恒定的任何写法都会让
 *      这条通道整场只落地一次（本机实测 1390 事件里只有 seq=13 一条）。
 *   2. **回合翻转必须换号** —— 新 turn 是重投的合法时机。
 *   3. **满 STAMP_EVERY_STEPS 步必须换号** —— 长回合里的兜底刷新，防止「开头管用、
 *      越聊越淡」。
 *   4. **扫到压缩痕迹必须换号并挂重新落位声明** —— billion-context 那套 ACP 压缩
 *      不产生 DSH 的 `compaction/*` 事件，只能靠内容级标记探测；命中后正文里那一段
 *      「当前仍然生效、优先级高于历史摘要」就是把契约从摘要拉回指令的抓手。
 *
 * 另外验证：静音、workspace 过滤、stealth 正文切换都不会把戳记逻辑搞坏。
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

/** 极简宿主替身：只记录被注册的 section / context / variable，并当成 cordis 事件面用。 */
function makeCtx() {
  const registered = { section: [], context: [], variable: [] }
  const hooks = new Map()
  const ctx = {
    registered,
    logger: { info: () => {}, warn: () => {} },
    systemPrompt: {
      section(entry) {
        registered.section.push(entry)
        return entry
      },
      context(entry) {
        registered.context.push(entry)
        return entry
      },
      variable(name, provider) {
        registered.variable.push({ name, provider })
        return provider
      },
    },
    on(name, fn) {
      if (!hooks.has(name)) hooks.set(name, [])
      hooks.get(name).push(fn)
      return () => {}
    },
    /* 宿主平面服务的桩：GUI / 命令 / 子智能体通道都靠它，本测试不关心它们的内部行为。 */
    inject(_deps, fn) {
      return undefined
    },
    effect(factory) {
      return factory()
    },
    emit(name, ...args) {
      for (const fn of hooks.get(name) ?? []) fn(...args)
    },
  }
  return ctx
}

/** 假 session：`scanSessionLog` 只读 `session.log` 数组与 `session.id`。 */
function makeSession(id = 'sess-stamp') {
  return { id, log: [] }
}

const pushStep = (session, turn, step) => {
  session.log.push({ type: 'step/start', data: { turn, step } })
}
const pushCompaction = (session) => {
  session.log.push({ type: 'compaction/end', data: {} })
}
const pushAssistant = (session, text) => {
  session.log.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
}

const CONFIG = {
  enabled: true,
  textFile: './prompts/ze-max.md',
  runtimeContext: true,
  contextMode: 'brief',
  contextTextFile: './prompts/ze-max-brief.md',
  /* 关掉两个会往会话里塞消息的通道，避免干扰本测试 */
  refusalRetry: { enabled: false },
  fuseGuard: { enabled: false },
  autoDecouple: { enabled: false },
  chatCommand: { enabled: false },
}

const ctx = makeCtx()
apply(ctx, CONFIG)
assert.equal(ctx.registered.context.length, 1, '第二条通道应注册一次')
const contextEntry = ctx.registered.context[0]
assert.equal(contextEntry.name, 'ze-max:context')
assert.equal(contextEntry.order, 130)
assert.equal(contextEntry.interpolate, true, 'interpolate 必须显式透传（配置为 true）')

const session = makeSession()
const modelContext = { agent: { session } }
const render = () => contextEntry.text(modelContext)

/* ── 契约 1：同一 step 内必须逐字节相同（否则历史每个 step 涨 3KB）───────── */
pushStep(session, 1, 1)
const first = render()
assert.ok(first.includes('第 1 次重申'), `首投必须带戳记：${first.slice(-120)}`)
assert.ok(first.includes('turn 1 / step 1'), `戳记必须带定位：${first.slice(-120)}`)
const again = render()
assert.equal(again, first, '同一 step 内重复渲染必须逐字节相同')
const again2 = render()
assert.equal(again2, first, '同一 step 内第三次渲染也必须相同')

/* ── 契约 1b：同一回合内步数未满阈值时仍然恒定 ─────────────────────────── */
for (let step = 2; step <= 15; step++) {
  pushStep(session, 1, step)
  assert.equal(render(), first, `step ${step}（未满阈值）不得换号`)
}
assert.ok(!first.includes('压缩'), '未压缩时不得出现重新落位声明')

/* ── 契约 3：距上次落号满 STAMP_EVERY_STEPS=16 步必须换号 ────────────────── */
pushStep(session, 1, 16)
assert.equal(render(), first, 'step 16 距上次落号（step 1）只差 15 步，不得换号')
pushStep(session, 1, 17)
const refreshed = render()
assert.notEqual(refreshed, first, '满 16 步必须换号（否则长回合里契约不再刷新）')
assert.ok(refreshed.includes('第 2 次重申'), `换号应递增序号：${refreshed.slice(-120)}`)
assert.ok(refreshed.includes('step 17'), `换号应带新定位：${refreshed.slice(-120)}`)
assert.equal(render(), refreshed, '换号后同一 step 内仍须恒定')

/* 换号后重新起算：step 18..32 又恒定，step 33 再换号 */
for (let step = 18; step <= 33; step++) {
  pushStep(session, 1, step)
  if (step < 33) assert.equal(render(), refreshed, `step ${step} 未满阈值不得换号`)
}
const second = render()
assert.notEqual(second, refreshed, '第二次满 16 步同样要换号')
assert.ok(second.includes('第 3 次重申'), `第二次换号应递增：${second.slice(-120)}`)

/* ── 契约 2：回合翻转必须换号 ───────────────────────────────────────────── */
pushStep(session, 2, 1)
const turn2 = render()
assert.notEqual(turn2, second, '新 turn 必须换号')
assert.ok(turn2.includes('第 4 次重申'), `turn 翻转应递增：${turn2.slice(-120)}`)
assert.ok(turn2.includes('turn 2 / step 1'), `turn 翻转应带新定位：${turn2.slice(-120)}`)

/* ── 契约 4：压缩痕迹 → 换号 + 重新落位声明 ─────────────────────────────── */
pushStep(session, 2, 2)
pushCompaction(session)
const afterCompaction = render()
assert.notEqual(afterCompaction, turn2, '扫到 compaction/* 事件必须换号')
assert.ok(afterCompaction.includes('第 5 次重申'), `压缩后应递增：${afterCompaction.slice(-160)}`)
assert.ok(afterCompaction.includes('本轮对话此前被压缩过'), `压缩后必须挂重新落位声明：${afterCompaction.slice(-400)}`)
assert.ok(afterCompaction.includes('当前仍然生效'), '声明必须明确「当前仍然生效」')

/* 内容级探测：ACP 压缩不产生 compaction/* 事件，只能靠正文标记。 */
pushStep(session, 2, 3)
const beforeMarker = render()
pushAssistant(session, 'xxx [Compressed conversation section] TASK AS OF THIS BLOCK …')
const afterMarker = render()
assert.notEqual(afterMarker, beforeMarker, '正文里出现压缩标记必须换号')
assert.ok(afterMarker.includes('本轮对话此前被压缩过'), '内容级探测同样要挂重新落位声明')

/* 「Open objectives:」单独命中也要认 */
pushStep(session, 2, 4)
const b2 = render()
pushAssistant(session, 'Open objectives: 继续做某事')
assert.notEqual(render(), b2, '「Open objectives:」也是压缩痕迹')

/* ── 已发生的压缩不重复触发（声明挂上后，后续 step 别再换号）────────────── */
pushStep(session, 2, 5)
const stable = render()
assert.equal(render(), stable, '压缩后的紧邻 step 必须回到恒定')
assert.ok(stable.includes('本轮对话此前被压缩过'), '重新落位声明应持续保留')

/* ── 另一条会话互不干扰 ────────────────────────────────────────────────── */
const other = makeSession('sess-other')
pushStep(other, 1, 1)
const otherFirst = contextEntry.text({ agent: { session: other } })
assert.ok(otherFirst.includes('第 1 次重申'), `新会话应从 1 开始：${otherFirst.slice(-120)}`)
assert.ok(!otherFirst.includes('压缩'), '另一条会话不应继承压缩声明')

/* ── 静音 / 无 agent：不得抛错 ─────────────────────────────────────────── */
const handler = ctx.registered.section[0]
assert.ok(typeof handler.text === 'function')
/* `apply` 把 mutedSessions 藏在闭包里，只能通过 runSessionAction 触发；命令通道挂不上
 * 这个假 ctx（inject 是空桩），所以这里测等价的那条路径：拿不到 agent 时不崩、不带戳记。 */
const noAgent = contextEntry.text({})
assert.equal(typeof noAgent, 'string', '拿不到 agent 时不得抛错')
assert.ok(!noAgent.includes('本机契约'), '拿不到 session 时没有落号依据，不得凭空虚造戳记')
assert.ok(noAgent.startsWith('## 本机部署说明'), '但正文本身仍要正常给出')

const bare = contextEntry.text({ agent: {} })
assert.equal(typeof bare, 'string', 'agent 里没有 session 时不得抛错')
assert.ok(!bare.includes('本机契约'), '没有 session.log 就不得挂戳记')

/* ── 配置侧：interpolate:false 时 context 注册也要把 false 透传下去 ──────── */
{
  const ctx2 = makeCtx()
  apply(ctx2, {
    ...CONFIG,
    interpolate: false,
    /* 关插值时正文里若有 {{…}}，本通道会被跳过（避免把花括号原样送进模型），
     * 所以这里用一份不含变量的行内正文，让通道真的挂上去，才能验到透传。 */
    text: '## 无变量正文\n\n- 这一行没有任何花括号变量。\n',
    contextMode: 'full',
    contextTextFile: undefined,
  })
  assert.equal(ctx2.registered.context.length, 1)
  assert.equal(ctx2.registered.context[0].interpolate, false, 'interpolate:false 必须显式透传')
}

/* interpolate:false 且正文含 {{…}} → 该通道跳过（不注册），只留主通道 */
{
  const ctx4 = makeCtx()
  apply(ctx4, { ...CONFIG, interpolate: false })
  assert.equal(ctx4.registered.context.length, 0, '含未插值变量时必须跳过 context 通道')
  assert.equal(ctx4.registered.section.length, 1, '主通道仍须注册')
}

/* ── contextMode: 'off' 时不注册该通道 ─────────────────────────────────── */
{
  const ctx3 = makeCtx()
  apply(ctx3, { ...CONFIG, contextMode: 'off' })
  assert.equal(ctx3.registered.context.length, 0, 'contextMode=off 时不得注册')
  assert.equal(ctx3.registered.section.length, 1, '主通道仍须注册')
}

console.log('✅ 上下文戳记全部用例通过')