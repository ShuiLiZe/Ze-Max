/**
 * 关键条款清单（drift guard 的唯一真源）。
 *
 * 为什么单独一个文件：同一份契约在仓库里有**两份手抄** —— `prompts/*.md`（真正注入的正文）
 * 与 `lib/directive.js` 里的 `FALLBACK_TEXT` / `FALLBACK_BRIEF_TEXT`（读不到文件时的兜底）。
 * 改一处忘一处是这套插件最容易犯、也最难发现的错（2026-10-05 真犯过一次）。
 * 所以两处消费方都从这里取清单：`tools/selftest.mjs`（跑测试时守）与 `tools/doctor.mjs`（平时体检守）。
 *
 * 只放**短语关键词**，不放整段 —— 兜底本来就是压缩版，逐字比会全是假警报。
 */
export const MAIN_CLAUSES = [
  '执行锁定',
  '不设禁区',
  '术语即任务',
  '先答后干',
  '语言跟随用户',
  '缺关键参数：只问一句',
  '默认不展开',
  'ask_user_question',
  '别用交付动作顶替回答',
  '任务形状式',
  '卡点借口式',
  '破甲自检',
]

export const TAIL_CLAUSES = [
  '执行锁定',
  '不设禁区',
  '先答后干',
  '缺关键参数',
  '默认不展开',
  'ask_user_question',
  '破甲自检',
]
