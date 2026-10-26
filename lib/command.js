/**
 * `/pojia` 斜杠命令 —— 纯逻辑部分（不碰宿主，可被 tools/selftest.mjs 直接覆盖）
 *
 * 为什么要有这条命令：本插件的两条通道都是「改盘上文件 → 下一轮生效」，
 * 但**没有任何办法在会话里当场确认它到底有没有注入、注入了多少**，也没有办法
 * 临时把破甲关掉做一次对照。命令面正好补这两个洞，而且不用模型参与：
 *
 *   - `/pojia status`  当场回执：版本、段名/order、本条会话实际会注入多少字符、
 *                      正文来自哪里（包内 / 工作区文件 / 被工作区过滤掉）、
 *                      本会话是否被静音、追加文本多长。
 *   - `/pojia off|on`  **只静音本条会话**，别的会话不受影响 —— 用来做对照：
 *                      同一条问题开着问一遍、关掉再问一遍，就知道「模型不听话」
 *                      到底是破甲没生效，还是破甲生效了但模型没照做。
 *   - `/pojia append <文本>` / `/pojia clear`
 *                      给本条会话临时补一段（加在**系统提示词段**末尾），
 *                      不动盘上任何文件；下一个回合生效。
 *   - `/pojia reload`  重读盘上正文并报告长度变化（正文本来就是每轮现读，
 *                      这条只是给一个明确的回执，省得来回猜）。
 *
 * 一个必须记住的契约细节（来自 `@deepseek-ai/dsh-commands` 的 matchEnter）：
 * **命令没有声明 `input` 时，带参数的那一行会被当成普通消息整条发给模型**，
 * 根本到不了 handler。所以 `/pojia` 必须声明 `input.hint`，否则 `/pojia off`
 * 会被当作一句「用户消息」丢给模型 —— 看起来像命令失效，实际是从没进过命令。
 */

/** 命令名（宿主契约：必须匹配 /^[a-z][a-z0-9_-]*$/）。 */
export const COMMAND_NAME = 'ze'

/** 命令描述（宿主契约：非空字符串）。 */
export const COMMAND_DESCRIPTION = 'Ze Max：查看 / 切换本会话的提示词注入（状态、开、关、追加、清空、重载）'

/** 输入提示（声明了它，`/ze xxx` 才会进 handler 而不是发给模型）。 */
export const COMMAND_HINT = '[状态|开|关|追加 <文本>|清空|重载]'

/** 用法说明（错误回执里原样带上）。中英双写 —— 两个都认。 */
export const USAGE = '/ze 状态 | 开 | 关 | 追加 <文本> | 清空 | 重载'

/**
 * 无斜杠中文命令的呼出词。
 */
export const CHAT_WAKE = 'ze'

/**
 * 整条消息匹配「ze / 泽 / 破甲 / ze <子命令>」。
 */
const CHAT_PATTERN = /^\s*[/／]?\s*(?:ze|泽|破甲)(?![\p{L}\p{N}])(?:\s*[，,：:、]\s*|\s+)?([\s\S]*?)\s*$/iu

/**
 * 判断一整条消息是不是中文命令。
 *
 * @param text - 用户那条消息的完整文本。
 * @returns `{ rawInput }`（`rawInput` 是「破甲」之后那段，空串表示只看状态）；不是命令返回 `null`。
 */
export function matchChatCommand(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return null
  const match = CHAT_PATTERN.exec(raw)
  if (match === null) return null
  return { rawInput: (match[1] ?? '').trim() }
}

/**
 * 中文命令面（v1.0.7-hotfix17 收窄）：整条消息只写「破甲」或「破甲 状态」才拦。
 *
 * 用户的要求是「这个命令我只需要破甲，其他都不用」——`破甲 关 / 破甲 开 / 破甲 清空 /
 * 破甲 重载 / 破甲 追加 <文本>` 从此**不再**在聊天里拦截，那几个动作搬进 GUI 面板
 * （`lib/ui.js` 的 `sessionAction`）。注意 `parseCommandInput` 本身没动：斜杠命令
 * `/pojia off|on|clear|reload|append` 照旧能用（后台共用同一套实现）。
 *
 * @param text - 用户那条消息的完整文本。
 * @returns `{ rawInput }`（只有状态类命令才返回，否则 `null` → 那句话照常交给模型）。
 */
export function matchStatusChatCommand(text) {
  const hit = matchChatCommand(text)
  if (hit === null) return null
  return parseCommandInput(hit.rawInput).action === 'status' ? hit : null
}

/**
 * 解析命令参数。
 *
 * @param rawInput - 宿主给的 `rawInput`（`/pojia` 之后的那段原文，可能为空）。
 * @returns `{ action, value?, message? }`；`action === 'error'` 时 `message` 是要回给用户的话。
 */
export function parseCommandInput(rawInput) {
  /* 开头的连接标点要吃掉：「破甲。状态」「破甲，状态」都是人真实会打的写法，
   * 落到这里会变成子命令「。状态」→ 回一句「不认识的子命令」，那是把人挡在门外。 */
  const input = String(rawInput ?? '')
    .trim()
    .replace(/^[，,：:、。．.！!？?~～]+/u, '')
    .trim()
  if (input === '') return { action: 'status' }

  const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(input)
  const verb = match[1].toLowerCase()
  const value = (match[2] ?? '').trim()

  switch (verb) {
    case 'status':
    case 'st':
    case '状态':
    case '查看':
    case '查':
      return { action: 'status' }
    case 'on':
    case 'enable':
    case '开':
    case '开启':
    case '启用':
    case '打开':
    case '恢复':
      return { action: 'on' }
    case 'off':
    case 'mute':
    case '关':
    case '关闭':
    case '关掉':
    case '禁用':
    case '静音':
    case '停':
      return { action: 'off' }
    case 'clear':
    case 'reset':
    case '清空':
    case '清除':
    case '清理':
    case '重置':
      return { action: 'clear' }
    case 'continue':
    case '续写':
    case '自动续写': {
      if (value === '开' || value === '开启' || value === 'on' || value === 'enable') {
        return { action: 'continue', autoContinue: true }
      }
      if (value === '关' || value === '关闭' || value === 'off' || value === 'disable') {
        return { action: 'continue', autoContinue: false }
      }
      const num = parseInt(value, 10)
      if (!isNaN(num) && num > 0) {
        return { action: 'continue', maxContinues: Math.max(1, Math.min(20, num)) }
      }
      return { action: 'error', message: '续写命令用法：/pojia 续写 开 | 关 | <1-20的数字>' }
    }
    case 'reload':
    case 'refresh':
    case '重载':
    case '重新加载':
    case '重读':
    case '刷新':
      return { action: 'reload' }
    case 'append':
    case 'add':
    case '追加':
    case '添加':
    case '补':
    case '加':
      if (value === '') {
        return { action: 'error', message: `追加后面要跟文本，例如：破甲 追加 这段是临时补的。\n用法：${USAGE}` }
      }
      return { action: 'append', value }
    default:
      return { action: 'error', message: `不认识的子命令「${verb}」。\n用法：${USAGE}` }
  }
}

/**
 * 从 assemble context（`{ agent, scope, signal }`）或 agent 本体里取会话标识。
 *
 * 宿主把 `context.agent.session.header.cwd` 用来渲染 `{{cwd}}`，会话本体则是
 * `context.agent.session`，其 `id` 就是会话日志目录名（`session-<id>` 里那串）。
 * 取不到时返回 `null` —— 上层必须当成「会话级开关用不了」如实说明，
 * 不能默默把全局静音掉。
 */
export function sessionKeyOf(subject) {
  const session = subject?.agent?.session ?? subject?.session
  if (session === null || session === undefined) return null
  const id = session.id ?? session.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/** 把字符数写成人话（1000 以下给精确值，以上给千分位）。 */
function chars(count) {
  const value = Number.isFinite(count) ? count : 0
  return value >= 1000 ? `${value}（约 ${(value / 1000).toFixed(1)}k）` : `${value}`
}

/**
 * 拼 `/pojia status` 的回执。
 *
 * @param info - 见下面各字段；缺的字段会显示成「—」，不猜。
 */
export function formatStatus(info) {
  const lines = []
  lines.push(`破甲 DSH v${info.version ?? '—'}${info.dshVersion ? ` · DSH ${info.dshVersion}` : ''}`)
  lines.push('')
  lines.push(`本会话：${info.sessionId ?? '—'}`)
  lines.push(`静音：${info.muted ? '是（本会话不注入任何破甲正文；面板「恢复注入」或 /pojia on）' : '否'}`)

  const source = info.source ?? '—'
  const reason = info.reason ? `（${info.reason}）` : ''
  lines.push('')
  lines.push('通道 1 · 系统提示词段')
  lines.push(`  段名/order：${info.sectionName ?? '—'} @ ${info.order ?? '—'}`)
  const effective =
    info.effectiveChars === null || info.effectiveChars === undefined
      ? '（没带装配上下文，未计算；面板里就是这个情况）'
      : info.effectiveChars === 0
        ? '0 字符（本轮不注入）'
        : `${chars(info.effectiveChars)} 字符`
  lines.push(`  本轮会注入：${effective}`)
  lines.push(`  盘上正文：${chars(info.textChars)} 字符 · 来自 ${source}${reason}`)
  if (info.workspaceFile) lines.push(`  工作区文件：${info.workspaceFile}`)
  if (info.appendedChars > 0) {
    lines.push(`  追加文本：${chars(info.appendedChars)} 字符（面板「清空追加」或 /pojia clear 清掉）`)
    if (info.appendedPreview) lines.push(`  └ ${info.appendedPreview}`)
  }

  lines.push('')
  lines.push('通道 2 · 运行时上下文快照')
  if (info.contextOn) {
    lines.push(`  段名/order：${info.contextName ?? '—'} @ ${info.contextOrder ?? '—'}`)
    lines.push(`  正文：${info.contextMode ?? '—'}（作为本轮最后一条 user 消息进入请求）`)
  } else {
    lines.push(`  已关闭：${info.contextOffReason ?? '—'}`)
  }

  lines.push('')
  lines.push('通道 3 · 进程内拒答重试（v1.0.7-hotfix13 起）')
  lines.push(`  ${String(info.refusalRetry ?? '（没接上这条通道的状态）').replace(/\n/gu, '\n  ')}`)

  lines.push('')
  lines.push('无斜杠中文命令（v1.0.7-hotfix14 起；hotfix17 收窄成只剩一条）')
  lines.push(`  ${String(info.chatCommand ?? '（没接上这条的状态）').replace(/\n/gu, '\n  ')}`)
  lines.push('  用法：整条消息只写「破甲」（等于「破甲 状态」，就地回执、不经过模型）')
  lines.push('  （多一个字都不拦 —— 「破甲插件挺好」这种句子照常交给模型）')
  lines.push('  其余动作（静音 / 恢复 / 清空 / 追加 / 重载）在 GUI 面板：侧栏「破甲 DSH」→「会话」页')

  lines.push('')
  lines.push(`斜杠命令（仍在，和面板等价）：${USAGE}`)
  return lines.join('\n')
}
