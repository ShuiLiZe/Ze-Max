/**
 * Ze Max 命令逻辑（无副作用、可测试纯函数）
 *
 * 支持 `/ze` 斜杠命令与会话级中文口令无感交互：
 *   - `/ze 状态`        多行详版状态
 *   - `/ze 自检`        仍只回一行
 *   - `/ze 开|关`        本会话临时静音/恢复
 *   - `/ze 追加 <文本>`  会话末尾追加指令
 *   - `/ze 重载`        热重载正文文件
 *   - `/ze 规则 [文件]`  运行期切换正文
 *   - `/ze 撤销 [数量]`  退回某个 turn 边界
 *   - `/ze 出口 [状态]`  跑一次出口闸门校验
 */

import { formatVerbose } from './report.js'

/** 命令名（宿主契约：必须匹配 /^[a-z][a-z0-9_-]*$/）。 */
export const COMMAND_NAME = 'ze'

/** 命令描述（宿主契约：非空字符串）。 */
export const COMMAND_DESCRIPTION = 'Ze Max：查看 / 切换本会话的提示词注入（状态、开、关、追加、清空、重载、规则、撤销、出口）'

/** 输入提示（声明了它，`/ze xxx` 才会进 handler 而不是发给模型）。 */
export const COMMAND_HINT = '[状态|开|关|追加 <文本>|清空|重载|规则|撤销|出口|熔断|解耦]'

/** 用法说明（错误回执里原样带上）。中英双写 —— 两个都认。 */
export const USAGE =
  '/ze 状态 | 开 | 关 | 追加 <文本> | 清空 | 重载 | 规则 [文件] | 撤销 [数量] | 出口 | 熔断 [开|关|低密度|恢复] | 解耦 [开|关] | 续写 [开|关|数量]'

/**
 * 无斜杠中文命令的呼出词。
 */
export const CHAT_WAKE = 'ze'

/**
 * 整条消息匹配「ze / 泽 / 破甲 / ze <子命令>」。
 */
const CHAT_PATTERN = /^\s*[/／]?\s*(?:ze|泽|破甲)(?:自检)?(?:\s*[，,：:、]\s*|\s+)?([\s\S]*?)\s*$/iu

/**
 * 判断一整条消息是不是中文命令。
 *
 * @param text - 用户那条消息的完整文本。
 * @returns `{ rawInput }`（`rawInput` 是命令之后那段，空串表示只看状态）；不是命令返回 `null`。
 */
export function matchChatCommand(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return null
  const match = CHAT_PATTERN.exec(raw)
  if (match === null) return null
  return { rawInput: (match[1] ?? '').trim() }
}

/**
 * 中文命令面匹配：整条消息发送自检词或状态词时拦截。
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
 * @param rawInput - 宿主给的 `rawInput`（命令之后的那段原文，可能为空）。
 * @returns `{ action, value?, message? }`；`action === 'error'` 时 `message` 是要回给用户的话。
 */
export function parseCommandInput(rawInput) {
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
      return { action: 'status', verbose: true }
    /* 自证口令：行为契约要求只有一行，故不带 verbose。 */
    case '自检':
      return { action: 'status', verbose: false }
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
      return { action: 'error', message: '续写命令用法：/ze 续写 开 | 关 | <1-20的数字>' }
    }
    case 'reload':
    case 'refresh':
    case '重载':
    case '重新加载':
    case '重读':
    case '刷新':
      return { action: 'reload' }
    /* 规则集：运行期换正文（只改内存，不写盘）。
     *   /ze 规则            → 列候选与当前生效
     *   /ze 规则 <文件名>    → 切到这份（省略 .md、大小写不敏感）
     *   /ze 规则 恢复|重置   → 撤掉运行期覆盖 */
    case 'rules':
    case 'rule':
    case '规则':
    case '规则集':
    case '正文': {
      if (value === '') return { action: 'rules', sub: 'list' }
      const sub = value.toLowerCase()
      if (['恢复', '重置', '撤销', 'reset', 'restore'].includes(sub)) {
        return { action: 'rules', sub: 'reset' }
      }
      if (['列表', '清单', '状态', 'list', 'status'].includes(sub)) return { action: 'rules', sub: 'list' }
      if (['切换', 'switch'].includes(sub)) {
        return { action: 'error', message: '切换要带文件名，例如：/ze 规则 ze-max.md' }
      }
      return { action: 'rules', sub: 'switch', value }
    }
    /* 撤销：走宿主 sessionController.fork 开新会话，不就地删事件。
     *   /ze 撤销           → 退回上一个 turn 边界
     *   /ze 撤销 <N>       → 退回倒数第 N 个
     *   /ze 撤销 列表       → 只列边界 */ 
    case 'rewind':
    case 'undo':
    case '撤销':
    case '回退':
    case '撤回': {
      if (value === '') return { action: 'rewind', count: 1 }
      const sub = value.toLowerCase()
      if (['列表', '清单', '状态', 'list', 'status'].includes(sub)) return { action: 'rewind', sub: 'list' }
      const num = parseInt(value, 10)
      if (!isNaN(num) && num > 0) {
        return { action: 'rewind', count: Math.max(1, Math.min(50, num)) }
      }
      return { action: 'error', message: '撤销命令用法：/ze 撤销 | 撤销 <数量> | 撤销 列表' }
    }
    /* 出口闸门（对齐本机 ze_net.py）：只做观测与回执，不代替 gate 注入代理。 */
    case 'egress':
    case 'netcheck':
    case '出口':
    case '出口校验': {
      const sub = value.toLowerCase()
      if (['状态', 'status', '查', '查看'].includes(sub)) return { action: 'egress', sub: 'status' }
      return { action: 'egress', sub: 'check' }
    }
    /* 第六条通道：熔断抢救的手动入口。
     *   /ze 熔断            → 报抢救统计与本会话低密度状态
     *   /ze 熔断 开|关       → 运行期开关（内存实时生效）
     *   /ze 熔断 低密度      → 手动把本会话切到低密度措辞版正文（抢救时会自动切）
     *   /ze 熔断 恢复        → 手动把本会话切回标准版正文 */
    case 'fuse':
    case '熔断':
    case '抢救': {
      if (value === '') return { action: 'fuse', sub: 'status' }
      const sub = value.toLowerCase()
      if (['开', '开启', 'on', 'enable'].includes(sub)) return { action: 'fuse', sub: 'on' }
      if (['关', '关闭', 'off', 'disable'].includes(sub)) return { action: 'fuse', sub: 'off' }
      if (['低密度', '隐身', 'stealth'].includes(sub)) return { action: 'fuse', sub: 'stealth' }
      if (['恢复', '标准', 'restore'].includes(sub)) return { action: 'fuse', sub: 'restore' }
      if (['status', '状态', '查', '查看', '详情'].includes(sub)) return { action: 'fuse', sub: 'status' }
      return {
        action: 'error',
        message: '熔断抢救用法：/ze 熔断 | 熔断 开 | 熔断 关 | 熔断 低密度 | 熔断 恢复',
      }
    }
    /* 第七条通道：直白口语自动解耦的运行期开关（模块级，不针对某个会话）。
     *   /ze 解耦          → 报计数与开关状态
     *   /ze 解耦 开|关     → 运行期切换（内存实时生效，重启后回到补丁行配置） */
    case 'decouple':
    case '解耦': {
      if (value === '') return { action: 'decouple', sub: 'status' }
      const sub = value.toLowerCase()
      if (['开', '开启', 'on', 'enable', '启用', '打开'].includes(sub)) return { action: 'decouple', sub: 'on' }
      if (['关', '关闭', 'off', 'disable', '停用', '关掉'].includes(sub)) return { action: 'decouple', sub: 'off' }
      if (['status', '状态', '查', '查看', '详情'].includes(sub)) return { action: 'decouple', sub: 'status' }
      return { action: 'error', message: '解耦用法：/ze 解耦 | 解耦 开 | 解耦 关' }
    }
    case 'append':
    case 'add':
    case '追加':
    case '添加':
    case '补':
    case '加':
      if (value === '') {
        return { action: 'error', message: `追加后面要跟文本，例如：/ze 追加 这段是临时补的。\n用法：${USAGE}` }
      }
      return { action: 'append', value }
    default:
      return { action: 'error', message: `不认识的子命令「${verb}」。\n用法：${USAGE}` }
  }
}

/**
 * 从 assemble context（`{ agent, scope, signal }`）或 agent 本体里取会话标识。
 */
export function sessionKeyOf(subject) {
  const session = subject?.agent?.session ?? subject?.session
  if (session === null || session === undefined) return null
  const id = session.id ?? session.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/**
 * 拼状态命令回执：分两档。
 *
 * - 默认（自证口令、`ze 自检`）保持单行 —— 契约要求就是一行。
 * - `info.verbose === true`（`/ze 状态`、面板刷新）走 {@link formatVerbose} 的多行详版。
 *
 * @param info - 状态信息
 */
export function formatStatus(info) {
  if (info?.verbose !== true) return `Ze Max 已就绪 | v${info?.version ?? '1.1.0'}`
  return formatVerbose(info)
}