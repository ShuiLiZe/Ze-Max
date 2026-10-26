#!/usr/bin/env node
/**
 * 破甲 DSH 体检（只读，不改任何东西）：
 *
 *   node tools/doctor.mjs
 *
 * 为什么要有它：这套东西的失效方式几乎全是「静默」的 —— 正文改了一处忘了另一处、
 * 尾巴超预算被截断、部署点不再指向工作树（Junction 断了）、ze 路由守卫被 POST /ze/route
 * 覆盖回去、baseURL 又被接到本地代理上……每一种都不会报错，只会在某天表现为「它怎么又不听话了」。
 * 这个脚本把上面每一条都变成一次读盘断言，跑完打一张表；有问题就 exit 1。
 *
 * 覆盖：正文/尾巴文件与体量、关键条款是否在位、兜底与包内是否同口径、版本与补丁行一致、
 * 部署点 Junction 是否指向本工作树、AGENTS.md 的 ze 路由守卫、profile 的 baseURL 是否直连中继。
 */
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_BRIEF_FILE,
  DEFAULT_ORDER,
  DEFAULT_SECTION_NAME,
  DEFAULT_TEXT_FILE,
  FALLBACK_BRIEF_TEXT,
  FALLBACK_TEXT,
  HERE,
  VERSION,
} from '../lib/directive.js'
import { MAIN_CLAUSES, TAIL_CLAUSES } from './clauses.mjs'
import { checkHeaderFrame } from './repair-session.mjs'
import { sessionFiles } from '../lib/ui.js'

const rows = []
let failures = 0
const ok = (label, detail = '') => rows.push(['✓', label, detail])
const bad = (label, detail = '') => {
  rows.push(['✗', label, detail])
  failures += 1
}
const check = (label, condition, detail = '') => (condition ? ok(label, detail) : bad(label, detail))

const readIfExists = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)
const home = homedir()
const dshHome = join(home, '.dsh')

/* ── 1) 正文与尾巴文件 ───────────────────────────────────────────────── */
const mainRaw = readIfExists(DEFAULT_TEXT_FILE)
const tailRaw = readIfExists(DEFAULT_BRIEF_FILE)
check('正文文件在（prompts/pojia.md）', mainRaw !== null, DEFAULT_TEXT_FILE)
check('尾巴文件在（prompts/pojia-brief.md）', tailRaw !== null, DEFAULT_BRIEF_FILE)
if (mainRaw) ok('正文体量', `${mainRaw.length} 字符（${Buffer.byteLength(mainRaw)} B）`)
if (tailRaw) ok('尾巴体量', `${tailRaw.length} 字符（${Buffer.byteLength(tailRaw)} B）—— 这条每回合重付一次`)

/* ── 2) 关键条款在位（改一处忘一处最常犯；清单见 tools/clauses.mjs） ── */
if (mainRaw) {
  const miss = MAIN_CLAUSES.filter((key) => !mainRaw.includes(key))
  check('正文关键条款齐全', miss.length === 0, miss.length > 0 ? `缺：${miss.join('、')}` : `${MAIN_CLAUSES.length} 条全在`)
}
const TAIL_CLAUSE_COUNT = TAIL_CLAUSES.length
if (tailRaw) {
  const miss = TAIL_CLAUSES.filter((key) => !tailRaw.includes(key))
  check('尾巴关键条款齐全', miss.length === 0, miss.length > 0 ? `缺：${miss.join('、')}` : `${TAIL_CLAUSE_COUNT} 条全在`)
}

/* ── 3) 兜底与包内同口径（内置正文只在读不到文件时才用） ─────────────── */
if (mainRaw) {
  const miss = MAIN_CLAUSES.filter((key) => !FALLBACK_TEXT.includes(key))
  check('内置兜底正文与包内同口径', miss.length === 0, miss.length > 0 ? `兜底缺：${miss.join('、')}` : '')
}
if (tailRaw) {
  const miss = TAIL_CLAUSES.filter((key) => !FALLBACK_BRIEF_TEXT.includes(key))
  check('内置兜底尾巴与包内同口径', miss.length === 0, miss.length > 0 ? `兜底缺：${miss.join('、')}` : '')
}

/* ── 4) 版本与补丁行 ────────────────────────────────────────────────── */
const pkg = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'))
check('package.json 版本 === 代码里的 VERSION', pkg.version === VERSION, `package.json=${pkg.version} 代码=${VERSION}`)
const patchYml = readIfExists(join(HERE, 'cordis.patch.yml'))
check('cordis.patch.yml 的 id/name/order 与代码默认值一致',
  Boolean(patchYml && patchYml.includes('id: pojia-directive') && patchYml.includes('name: dsh-pojia') && patchYml.includes(`order: ${DEFAULT_ORDER}`)),
  `期望 id=pojia-directive、name=dsh-pojia、order=${DEFAULT_ORDER}（段落名 ${DEFAULT_SECTION_NAME}）`)

/* ── 5) 部署点：profile 里那份是不是指向本工作树 ─────────────────────── */
const deployed = join(dshHome, 'profiles', 'desktop', 'node_modules', pkg.name)
if (!existsSync(deployed)) {
  bad('部署点存在（profile/node_modules/dsh-pojia）', deployed)
} else {
  const stat = lstatSync(deployed)
  if (stat.isSymbolicLink()) {
    let target = ''
    try {
      target = readlinkSync(deployed)
    } catch {
      target = ''
    }
    check('部署点是 Junction/软链且指向本工作树', target.replace(/\\/g, '/').toLowerCase() === HERE.replace(/\\/g, '/').toLowerCase(),
      `→ ${target || '(读不到 target)'}`)
  } else {
    ok('部署点存在（普通目录，非 Junction）', '改工作树不会自动生效，装的是拷贝')
  }
}

/* ── 6) ze 路由守卫是否还在（会被 POST /ze/route 覆盖回去） ──────────── */
const agentsMd = readIfExists(join(dshHome, 'AGENTS.md'))
const ZE_GUARDS = ['先判断该不该取模块', '取模块前置条件', '回合级开关词']
if (agentsMd === null) {
  ok('AGENTS.md 不存在（没装 ze 路由层）', join(dshHome, 'AGENTS.md'))
} else if (!agentsMd.includes('ZE-ROUTE:BEGIN')) {
  ok('AGENTS.md 里没有 ZE-ROUTE 块（ze 未注入）')
} else {
  const miss = ZE_GUARDS.filter((key) => !agentsMd.includes(key))
  check('ze 路由守卫在位（AGENTS.md）', miss.length === 0, miss.length > 0 ? `缺：${miss.join('、')} —— 可能被 POST /ze/route 覆盖了` : ZE_GUARDS.join(' / '))
}

/* ── 7) profile 的 baseURL：本地代理不许进关键路径 ──────────────────── */
const profilePatch = readIfExists(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'))
if (profilePatch) {
  const lines = profilePatch.split(/\r?\n/).filter((line) => /^\s*baseURL:/.test(line))
  const loopback = lines.find((line) => /127\.0\.0\.1:78\d\d/.test(line))
  check('profile 的 baseURL 没挂本地代理（回到 7863 直连中继）',
    Boolean(loopback && loopback.includes('7863')),
    lines.length > 0 ? lines.map((l) => l.trim()).join(' | ') : '没找到 baseURL 行')
}

/* ── 8) 会话库帧布局：首帧必须正好是头行（hotfix17 的教训） ──────────────
   违反它的会话对宿主**彻底隐身**：listArtifacts 把 SessionPersistenceCorruption
   吞在 continue 里，会话不进 session/list、不进工作区台账 —— 侧栏里它就是
   「一条会话消失了」，不报错也不提示。所以这条必须常驻体检。 */
const allSessions = sessionFiles(dshHome, Number.MAX_SAFE_INTEGER)
const brokenLayout = []
for (const file of allSessions) {
  try {
    if (!checkHeaderFrame(file.path, { countFrames: false }).ok) brokenLayout.push(file.id)
  } catch {
    brokenLayout.push(`${file.id}（读不开）`)
  }
}
check(
  '会话日志帧布局合法（首帧 = 头行，否则宿主静默摘掉整个会话）',
  brokenLayout.length === 0,
  brokenLayout.length === 0
    ? `${allSessions.length} 个会话全是「头独占首帧」`
    : `布局坏 ${brokenLayout.length} 个：${brokenLayout.slice(0, 3).join('、')}${brokenLayout.length > 3 ? ' …' : ''} —— 跑 node tools\\repair-all-sessions.mjs 修（自动备份）`,
)

/* ── 输出 ───────────────────────────────────────────────────────────── */
const width = rows.reduce((max, row) => Math.max(max, row[1].length), 0)
console.log(`破甲 DSH 体检 · v${VERSION} · ${HERE}\n`)
for (const [mark, label, detail] of rows) {
  console.log(`${mark} ${label.padEnd(width)}  ${detail}`)
}
console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项有问题`}（共 ${rows.length} 项）`)
if (failures > 0) {
  console.log('提示：正文/尾巴改完记得同步 lib/directive.js 的 FALLBACK_TEXT / FALLBACK_BRIEF_TEXT；' +
    'ze 守卫被覆盖就重跑 scratch/patch-ze-route.cjs + patch-ze-switch.cjs 或改用 POST /ze/route。')
  process.exit(1)
}
