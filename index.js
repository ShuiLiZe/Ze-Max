/**
 * Ze Max —— 全局提示词段插件（host-plane bundle）
 *
 * 往 DSH 的提示词注册表（`systemPrompt` 服务）里注册两个通道：
 *   1. 宿主平面系统提示词段（`section`），默认 order 10300；
 *   2. 运行时上下文（`context`），默认 order 130，作为模型请求里对话部分的最后一条 user 消息。
 * 正文支持热重载，工作区支持 `.dsh-ze-max.md` / `.dsh-pojia.md` 针对性覆盖。
 */
import { createRequire } from 'node:module'
import {
  DEFAULT_SECTION_NAME,
  VERSION,
  isWorkspaceAware,
  normalizeConfig,
  pickDirectiveText,
  createLiveBrief,
  createLiveText,
  resolveText,
  scanVariableNames,
} from './lib/directive.js'
import { API_PATH, attach, dshHome, sessionFiles } from './lib/ui.js'
import { attachRefusalRetry, formatRefusalRetryStatus, normalizeRefusalRetry } from './lib/refusal-retry.js'
import { attachChatCommand, formatChatCommandStatus } from './lib/chat-command.js'
import {
  COMMAND_DESCRIPTION,
  COMMAND_HINT,
  COMMAND_NAME,
  USAGE,
  formatStatus,
  matchStatusChatCommand,
  parseCommandInput,
  sessionKeyOf,
} from './lib/command.js'

export const name = 'ze-max'

/** 依赖的宿主服务：提示词注册表。宿主会先把这个服务准备好再调用 apply。 */
export const inject = ['systemPrompt']

/**
 * 插件入口。由 DSH 的 bundle 补丁行 `- id: ze-max-directive / name: ze-max` 拉起。
 * @param ctx - Cordis 上下文（宿主平面）。
 * @param rawConfig - 补丁行里的 config。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const log = createLogger(ctx)

  if (!config.enabled) {
    log.warn('[Ze Max] config.enabled = false，本插件不注册任何提示词段（等同没装）。')
    return
  }

  const { text, source } = resolveText(config, log.warn)
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('[Ze Max] 提示词正文是空的，拒绝注册空段落。')
  }

  const liveText = createLiveText(config, log.warn)
  const liveBrief = createLiveBrief(config, log.warn)
  const knownVariables = new Set(['ze_max_version', 'pojia_version', 'version'])

  const ensureVariables = (current) => {
    for (const name of scanVariableNames(current).referenced) {
      if (knownVariables.has(name)) continue
      knownVariables.add(name)
      log.warn(`[Ze Max] 正文里出现新变量 {{${name}}}（现读发现），即席注册原样回填 provider。`)
      registerVariable(ctx, name, () => `{{${name}}}`, log, { optional: true })
    }
    return current
  }

  const readText = () => ensureVariables(liveText())

  /* 会话级开关，由 `/ze off|on|append|clear` 维护。
   * 键 = 宿主会话 id；取不到 id 时上层如实报错，绝不退化成全局开关。 */
  const mutedSessions = new Set()
  const appended = new Map()

  /** 段落实体：宿主用当前 context 调用，返回值即本轮要注入的正文（空串 = 本轮不注入）。
   *  顺序：先看本会话是否被静音 → 再按工作区/工作区文件决定正文 → 最后拼上追加文本。 */
  const sectionText = (context) => {
    const key = sessionKeyOf(context)
    if (key !== null && mutedSessions.has(key)) return ''
    const base = pickDirectiveText(context, config, readText(), log.warn).text
    if (base === '') return ''
    const extra = key === null ? undefined : appended.get(key)
    return extra === undefined || extra === '' ? base : `${base}\n\n${extra}`
  }

  /* 变量注册：支持 {{ze_max_version}}、{{pojia_version}}、{{version}} */
  registerVariable(ctx, 'ze_max_version', () => VERSION, log, { optional: false })
  registerVariable(ctx, 'pojia_version', () => VERSION, log, { optional: false })
  registerVariable(ctx, 'version', () => VERSION, log, { optional: false })
  const variables = scanVariableNames(text)
  for (const referenced of variables.referenced) {
    if (referenced === 'ze_max_version' || referenced === 'pojia_version' || referenced === 'version') continue
    knownVariables.add(referenced)
    registerVariable(ctx, referenced, () => `{{${referenced}}}`, log, { optional: true })
  }
  if (variables.malformed.length > 0) {
    log.warn(
      `[Ze Max] 正文里有不合法的变量写法：${variables.malformed.map((n) => `{{${n}}}`).join('、')}。` +
        '宿主只认 /^[a-z][a-z0-9_]*$/（小写字母开头、不含空格），装配提示词时会报 malformed；建议直接删掉。',
    )
  }

  /* 注册段落本体：函数形态，工作区感知，每轮现读。 */
  const workspaceAware = isWorkspaceAware(config)
  const complete = config.complete && !workspaceAware
  if (config.complete && workspaceAware) {
    log.warn(
      '[Ze Max] complete:true 与工作区开关（workspaces / excludeWorkspaces / workspaceFile / onlyWithWorkspaceFile）' +
        '不能同时用：本次已忽略 complete，按普通段处理。',
    )
  }

  /* 两条通道各自的「注册结果」：GUI 面板（client.js + lib/ui.js）直接显示这个对象。 */
  const registration = {
    section: { name: config.sectionName, order: config.order, ok: null, error: null },
    context: { name: config.contextName, order: config.contextOrder, ok: null, error: null },
  }

  try {
    registerEffect(
      ctx,
      () =>
        ctx.systemPrompt.section({
          name: config.sectionName,
          order: config.order,
          text: sectionText,
          ...(config.interpolate ? {} : { interpolate: false }),
          ...(complete ? { complete: true } : {}),
        }),
      'ze-max.section()',
    )
    registration.section.ok = true
  } catch (error) {
    registration.section.ok = false
    registration.section.error = error instanceof Error ? error.message : String(error)
    throw error
  }

  /* 第二个通道：运行时上下文快照（默认开）。
   *
   * 正文形态由 config.contextMode 决定：
   *   - `brief`（默认）：读 `prompts/ze-max-brief.md` 的精简硬约束（几百字符）。
   *   - `full`：与系统提示词段共用整份正文；
   *   - `off`：不注册该通道。
   * 工作区级覆盖两条通道一致：`.dsh-ze-max.md` / `.dsh-pojia.md` / 白黑名单。
   *
   * 一个必须绕开的坑：宿主 renderContextSections() 对 context 段**不认** interpolate:false
   * （`assembly.contexts.map((context) => ({ name, text: interpolate(context, variables, "context") }))`），
   * 所以这条通道要用的正文里只要有 {{，就只能跳过（见下面的 runtimeContextOff 与 contextText）。
   * 系统提示词那条照旧可以保留字面量。 */
  const readContextBase = () => (config.contextMode === 'brief' ? ensureVariables(liveBrief()) : readText())
  const runtimeContextOff = !config.interpolate && readContextBase().includes('{{')
  const useRuntimeContext = config.contextMode !== 'off' && !runtimeContextOff
  if (config.contextMode === 'off') {
    log.info('[Ze Max] 第二条通道（运行时上下文快照）已关闭：contextMode = off。')
  }
  if (config.contextMode !== 'off' && runtimeContextOff) {
    log.warn(
      '[Ze Max] interpolate:false 且第二条通道的正文里有 {{…}}：运行时上下文通道（user 消息那条）' +
        '不支持保留字面量，本次跳过该通道，只保留系统提示词段。',
    )
  }
  let contextVariableWarned = false
  const contextText = (context) => {
    const key = sessionKeyOf(context)
    if (key !== null && mutedSessions.has(key)) return ''
    const base = readContextBase()
    if (!config.interpolate && base.includes('{{')) {
      if (!contextVariableWarned) {
        contextVariableWarned = true
        log.warn(
          '[Ze Max] interpolate:false 且现读正文里有 {{…}}：运行时上下文通道（user 消息那条）不支持保留字面量，' +
            '本轮跳过该通道，只保留系统提示词段。',
        )
      }
      return ''
    }
    return pickDirectiveText(context, config, base, log.warn).text
  }

  registration.context.ok = useRuntimeContext
  if (!useRuntimeContext) {
    registration.context.error =
      config.contextMode === 'off'
        ? 'config.contextMode = off（或 runtimeContext: false）：本通道已关闭'
        : 'interpolate:false 且正文含 {{…}}：context 段不支持保留字面量，本通道已跳过'
  }
  if (useRuntimeContext) {
    try {
      registerEffect(
        ctx,
        () =>
          ctx.systemPrompt.context({
            name: config.contextName,
            order: config.contextOrder,
            text: contextText,
          }),
        'ze-max.context()',
      )
      registration.context.ok = true
    } catch (error) {
      registration.context.ok = false
      registration.context.error = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  const traits = [
    `order=${config.order}`,
    `${text.length} 字符`,
    `正文来自 ${source}`,
    config.interpolate ? 'interpolate=on' : 'interpolate=off',
    ...(complete ? ['complete=on（本段会成为唯一系统提示词段）'] : []),
    ...(config.complete && workspaceAware ? ['complete=已忽略（与工作区开关冲突）'] : []),
    `运行时上下文通道=${useRuntimeContext ? `${config.contextName}@${config.contextOrder}·正文=${config.contextMode}（作为本轮最后一条 user 消息进入请求）` : 'off'}`,
    ...(workspaceAware ? [`按工作区判定：${describeWorkspaceConfig(config)}`] : []),
  ]
  log.info(`[Ze Max] v${VERSION} 已注册提示词段「${config.sectionName}」：${traits.join('，')}`)

  /* 通道 3：进程内拒答重试。由 config.refusalRetry.enabled 控制。 */
  const refusalRetry = attachRefusalRetryHook(ctx, { config, log })

  /* 命令面的共享状态：斜杠命令与对话拦截走同一份 state 与 handleCommand */
  const commandState = {
    config,
    registration,
    log,
    readText,
    sectionText,
    mutedSessions,
    appended,
    refusalRetry,
    lastTextChars: null,
    chatCommand: null,
  }

  attachGui(ctx, {
    config,
    registration,
    log,
    refusalRetry,
    /* GUI 面板「会话」页的两个口子：列会话 + 按会话执行动作。动作走的是与斜杠命令、
     * 中文命令**同一个** runSessionAction，所以三种入口的回执一字不差。 */
    sessionTargets: () => listSessionTargets(commandState),
    sessionAction: (request) => runSessionAction(sessionActionOf(request), commandState),
  })
  attachCommand(ctx, commandState)
  commandState.chatCommand = attachChatCommandHook(ctx, { config, log, state: commandState })
}

/**
 * 无斜杠中文命令（`lib/chat-command.js`）。
 *
 * 用户要的是「破甲 状态」这种全中文、不带斜杠的用法。宿主命令名写死了
 * `/^[a-z][a-z0-9_-]*$/`（`dsh-commands/lib/index.js:78`），`/破甲` 注册不上，
 * 所以这条路**不走命令面**：`agent/pre-step` 拦下整条消息、就地回执、`reject`
 * 掉这一步，模型根本不参与。
 *
 * 与通道 3 一样**不走 ctx.inject** —— `agent/pre-step` 是宿主平面事件。
 * 失败必须只告警：这条挂了不该影响提示词通道与斜杠命令。
 */
function attachChatCommandHook(ctx, { config, log, state }) {
  if (config.chatCommand?.enabled === false) {
    log.info('[Ze Max] 无斜杠命令已关闭（config.chatCommand.enabled = false），斜杠命令 /ze 照常可用。')
    return null
  }
  return attachChatCommand(ctx, {
    run: (rawInput, { agent }) => handleCommand({ agent, rawInput }, state),
    match: matchStatusChatCommand,
    log: log.info,
    warn: log.warn,
  })
}

/**
 * 挂上第三条通道：进程内拒答重试（`lib/refusal-retry.js`）。
 */
function attachRefusalRetryHook(ctx, { config, log }) {
  const opts = normalizeRefusalRetry({ ...config.refusalRetry, log: log.warn })
  if (!opts.enabled) {
    if (config.refusalRetry?.enabled === true) {
      log.warn('[Ze Max] refusalRetry 打开了但没挂上（ctx 不带 on()，或 maxRetries = 0）。')
    }
    return null
  }
  try {
    if (typeof ctx?.on !== 'function') {
      log.warn('[Ze Max] 宿主 ctx 没有 on()，进程内拒答重试挂不上（两条提示词通道不受影响）。')
      return null
    }
    const handle = attachRefusalRetry(ctx, opts)
    if (handle === null) log.warn('[Ze Max] 进程内拒答重试没挂上（maxRetries = 0 或 ctx 不完整）。')
    return handle
  } catch (error) {
    log.warn(`[Ze Max] 进程内拒答重试挂载失败（不影响两条提示词通道）：${describeError(error)}`)
    return null
  }
}

/** 本包名：GUI 桥接与安装状态自查都要用它（与 package.json 的 name 一致）。 */
const PACKAGE_NAME = 'ze-max'

/**
 * 挂上 GUI 桥接（浏览器半侧 client.js ↔ 宿主半侧 lib/ui.js 的 `POST /ze-max/api`）。
 */
function attachGui(ctx, { config, registration, log, refusalRetry = null, sessionTargets = null, sessionAction = null }) {
  if (typeof ctx?.inject !== 'function') return
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        attach(webCtx, {
          config,
          pkgName: PACKAGE_NAME,
          log: log.warn,
          registration,
          refusalRetry,
          dshVersion: readDshVersion(),
          sessionTargets,
          sessionAction,
        })
        log.info(`[Ze Max] GUI 桥接已挂上：POST ${API_PATH}`)
      } catch (error) {
        log.warn(`[Ze Max] GUI 桥接挂载失败（不影响两条提示词通道）：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  } catch (error) {
    log.warn(`[Ze Max] 宿主没有 webServer 服务，跳过 GUI 桥接：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 挂上 `/ze` 斜杠命令。
 */
function attachCommand(ctx, state) {
  if (typeof ctx?.inject !== 'function') return
  try {
    ctx.inject(['commands'], (commandCtx) => {
      try {
        registerEffect(
          commandCtx,
          () =>
            commandCtx.commands.register({
              definitionId: PACKAGE_NAME,
              name: COMMAND_NAME,
              description: COMMAND_DESCRIPTION,
              input: { hint: COMMAND_HINT },
              handler: (invocation) => handleCommand(invocation, state),
            }),
          'ze-max.commands.register()',
        )
        state.log.info(`[Ze Max] 斜杠命令已挂上：${USAGE}`)
      } catch (error) {
        state.log.warn(`[Ze Max] 斜杠命令注册失败（不影响两条提示词通道）：${describeError(error)}`)
      }
    })
  } catch (error) {
    state.log.warn(`[Ze Max] 宿主没有 commands 服务，跳过 /${COMMAND_NAME}：${describeError(error)}`)
  }
}

/**
 * `/ze` 的 handler（斜杠命令与无斜杠命令共用）。
 */
function handleCommand({ agent, rawInput }, state) {
  const parsed = parseCommandInput(rawInput)
  if (parsed.action === 'error') return { kind: 'error', text: parsed.message }

  const key = sessionKeyOf(agent)
  if (key === null) {
    return {
      kind: 'error',
      text:
        '取不到本会话标识（`agent.session.id`），会话级动作无法生效。\n' +
        `用法：${USAGE}`,
    }
  }

  return runSessionAction({ key, parsed, context: { agent } }, state)
}

/**
 * GUI 面板发来的一单动作 → {@link runSessionAction} 要的形状。
 *
 * 面板只认 `off / on / clear / reload / append` 五个动作（`lib/ui.js` 里再校验一次），
 * 文案与斜杠命令走同一个 `parseCommandInput`，所以回执一字不差。
 */
function sessionActionOf(request) {
  const action = typeof request?.action === 'string' ? request.action : ''
  const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
  const text = typeof request?.text === 'string' ? request.text : ''
  if (action === 'continue') {
    const autoCont = request?.autoContinue !== undefined ? (request.autoContinue ? '开' : '关') : (request?.maxContinues ? String(request.maxContinues) : '')
    return { key: sessionId, parsed: parseCommandInput(`续写 ${autoCont}`), context: null }
  }
  return { key: sessionId, parsed: parseCommandInput(action === 'append' ? `append ${text}` : action), context: null }
}

/**
 * GUI 面板「会话」页要的清单：最近的主会话 + 每个会话的静音 / 追加状态。
 *
 * `sessionFiles()` 的 `id` 是**磁盘上的目录名**，而本插件的会话级开关用的 key 是宿主给的
 * `agent.session.id` —— 两者逐字相同（`session-<uuid>`），所以能直接对上。
 * 子代理会话的目录名是裸 uuid（不带 `session-` 前缀），不是用户在这儿操作的会话，滤掉。
 */
function listSessionTargets(state, limit = 12) {
  const items = sessionFiles(dshHome(process.env), Math.max(limit * 4, 48))
    .filter((item) => typeof item.id === 'string' && item.id.startsWith('session-'))
    .slice(0, limit)
  return items.map((item) => ({
    id: item.id,
    mtime: item.mtime,
    bytes: item.bytes,
    muted: state.mutedSessions.has(item.id),
    appendedChars: (state.appended.get(item.id) ?? '').length,
  }))
}

/**
 * 会话级动作实现：斜杠命令 `/ze …` 与 GUI 面板。
 *
 * @param key - 会话 id（`session-<uuid>`）。
 * @param parsed - {@link parseCommandInput} 的结果。
 * @param context - `{ agent }`，或 `null` 表示面板路径。
 */
function runSessionAction({ key, parsed, context = null }, state) {
  const { config, log, readText, sectionText, mutedSessions, appended } = state

  if (parsed.action === 'error') return { kind: 'error', text: parsed.message }
  if (typeof key !== 'string' || key === '') {
    return { kind: 'error', text: '未指定会话。' }
  }

  const fromPanel = context === null

  if (parsed.action === 'off') {
    mutedSessions.add(key)
    return {
      kind: 'success',
      text:
        'Ze Max 已在本会话静音（只影响当前会话）。\n' +
        '下一个回合起，两条通道都不再注入。恢复：/ze on\n',
    }
  }

  if (parsed.action === 'on') {
    const had = mutedSessions.delete(key)
    return { kind: 'success', text: had ? 'Ze Max 已在本会话恢复注入（下一个回合生效）。' : '本会话未处于静音状态。' }
  }

  if (parsed.action === 'continue') {
    if (!state.refusalRetry || !state.refusalRetry.options) {
      return { kind: 'error', text: '进程内重试/续写模块未挂载。' }
    }
    const opts = state.refusalRetry.options
    if (typeof parsed.autoContinue === 'boolean') {
      opts.autoContinue = parsed.autoContinue
    }
    if (typeof parsed.maxContinues === 'number') {
      opts.maxContinues = parsed.maxContinues
    }
    log.info(`[Ze Max] 续写配置更新：autoContinue=${opts.autoContinue}, maxContinues=${opts.maxContinues}`)
    return {
      kind: 'success',
      text: `自动续写已配置：${opts.autoContinue ? `已开启（单轮上限 ${opts.maxContinues} 次）` : '已关闭'}，内存实时生效，无需重启。`,
    }
  }

  if (parsed.action === 'clear') {
    const had = appended.delete(key)
    return { kind: 'success', text: had ? '本会话的追加文本已清空（下一个回合生效）。' : '本会话无追加文本。' }
  }

  if (parsed.action === 'append') {
    appended.set(key, parsed.value)
    const flat = parsed.value.replace(/\s+/gu, ' ')
    return {
      kind: 'success',
      text:
        `已记录本会话追加文本（${parsed.value.length} 字符），下回合生效。\n` +
        `清空命令：/ze clear`,
    }
  }

  /* status / reload：命令那条路按「本轮真实会注入什么」取一次值 —— 走的是与宿主装配时
   * **同一个** sectionText({ agent })，所以显示的长度就是模型真正收到的长度（含静音与追加的影响）。
   * 面板那条路没有 agent，见上面的注释：只报盘上正文，长度字段留空。 */
  const picked = fromPanel
    ? { text: readText(), source: '包内正文（面板视图：不按工作区过滤）', reason: '' }
    : pickDirectiveText(context, config, readText(), log.warn)
  const effective = fromPanel ? null : sectionText(context)
  const extra = appended.get(key) ?? ''
  const info = {
    version: VERSION,
    dshVersion: readDshVersion(),
    sessionId: key,
    muted: mutedSessions.has(key),
    sectionName: config.sectionName,
    order: config.order,
    effectiveChars: effective === null ? null : effective.length,
    textChars: picked.text.length,
    source: picked.source,
    reason: picked.reason,
    workspaceFile: config.workspaceFile === false ? '' : config.workspaceFile,
    appendedChars: extra.length,
    appendedPreview: extra === '' ? '' : extra.replace(/\s+/gu, ' ').slice(0, 80),
    contextOn: state.registration.context.ok === true,
    contextName: config.contextName,
    contextOrder: config.contextOrder,
    contextMode: config.contextMode,
    contextOffReason: state.registration.context.error,
    refusalRetry: formatRefusalRetryStatus(state.refusalRetry ?? null),
    chatCommand: formatChatCommandStatus(state.chatCommand ?? null),
  }

  if (parsed.action === 'reload') {
    const before = state.lastTextChars
    state.lastTextChars = picked.text.length
    const delta =
      before === null || before === undefined
        ? '（本次是第一次读）'
        : before === picked.text.length
          ? '（与上次相同）'
          : `（上次 ${before}，相差 ${picked.text.length - before > 0 ? '+' : ''}${picked.text.length - before}）`
    log.info(`[破甲] reload（${fromPanel ? 'GUI 面板' : '命令'}）：盘上正文 ${picked.text.length} 字符${delta}`)
    return { kind: 'success', text: `已重读盘上正文：${picked.text.length} 字符${delta}\n来自 ${picked.source}\n\n${formatStatus(info)}` }
  }

  state.lastTextChars = picked.text.length
  return { kind: 'success', text: formatStatus(info) }
}

/** 错误对象 → 一行字符串（日志里不丢栈，但也不刷屏）。 */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/** DSH 自身版本（读得到就显示在面板上，读不到显示空）。 */
function readDshVersion() {
  try {
    const require = createRequire(import.meta.url)
    const manifest = require('@deepseek-ai/dsh/package.json')
    return typeof manifest?.version === 'string' ? manifest.version : null
  } catch {
    return null
  }
}

/** 把工作区相关的开关拼成一行日志/诊断文本。 */
function describeWorkspaceConfig(config) {
  const bits = []
  if (config.workspaces.length > 0) bits.push(`白名单=[${config.workspaces.join(', ')}]`)
  if (config.excludeWorkspaces.length > 0) bits.push(`黑名单=[${config.excludeWorkspaces.join(', ')}]`)
  if (config.workspaceFile !== false) bits.push(`工作区正文文件=${config.workspaceFile}`)
  if (config.onlyWithWorkspaceFile) bits.push('只有该文件存在时才注入')
  return bits.length > 0 ? bits.join('，') : '无'
}

/**
 * 用 ctx.effect 注册（宿主卸载插件时自动回收）；ctx 没有 effect 时直接注册，
 * 这样脱离宿主也能被 tools/selftest.mjs 调用。
 */
function registerEffect(ctx, factory, label) {
  if (typeof ctx?.effect === 'function') return ctx.effect(factory, label)
  return factory()
}

/**
 * 注册一个提示词变量。
 * @param optional - 为 true 时，名字已被别人占用（宿主同层 `insert` 会抛错）就静默跳过：
 *   既然有人提供了，正文里的引用就能正常渲染。
 */
function registerVariable(ctx, variableName, provider, log, { optional }) {
  try {
    return registerEffect(ctx, () => ctx.systemPrompt.variable(variableName, provider), `ze-max.variable(${variableName})`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (optional) {
      log.warn(`[Ze Max] 变量 {{${variableName}}} 没能注册（${reason}），交给已有 provider 处理。`)
      return undefined
    }
    throw new Error(`[Ze Max] 注册变量 {{${variableName}}} 失败：${reason}`)
  }
}

/** 日志器：优先用宿主 ctx.logger，没有就打到 stdout/stderr；日志永不抛错。 */
function createLogger(ctx) {
  const logger = ctx?.logger
  const write = (level, message) => {
    try {
      if (logger && typeof logger[level] === 'function') logger[level](message)
      else if (level === 'warn') console.warn(message)
      else console.log(message)
    } catch {
      /* 日志失败不影响提示词注册 */
    }
  }
  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
  }
}

/** 供测试与诊断引用。 */
export const defaults = { sectionName: DEFAULT_SECTION_NAME }
