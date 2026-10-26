#!/usr/bin/env node
/**
 * 本机暴露面自检（exposure-audit）
 *
 * 为什么有这个工具：本机跑着好几个「自己人用」的服务（模型中转、Web GUI、代理），
 * 它们大多绑在 `0.0.0.0` / `::` 上、靠「反正只有我知道端口」当安全措施。只要
 * Windows 防火墙一关，这些端口对整个局域网就是敞开的；而中转类服务的密钥往往明文
 * 躺在配置文件里。`智:newapi-redteam-audit` 那套审计流程本来是打外部中转站的，
 * 把它收窄成一台机器上的自检，就变成这个工具。
 *
 * 它回答四个问题：
 *   1. 防火墙现在是开还是关？（关 = 下面每一条的严重度都往上翻）
 *   2. 哪些端口绑在非回环地址上？分别是哪个进程？
 *   3. 这些端口里，有没有不认证就能读到东西的 HTTP 服务？（哨兵路径探一下）
 *   4. 这些服务目录下的凭据文件，ACL 有没有对全体用户敞开？
 *
 * 设计约束（有意为之）：
 *   - **只读**。不写任何目标文件、不发破坏性请求、不跑限流压测。
 *   - **不打印任何密钥值**。只报文件路径、ACL 与「能不能被普通用户读到」这个结论。
 *   - **外部命令只用纯 ASCII 输出**（netsh / netstat / tasklist / icacls / PowerShell 的
 *     JSON 输出），避免中文 Windows 下的代码页乱码 —— 这个坑在本仓库踩过：
 *     Windows PowerShell 5.1 按 ANSI 读 UTF-8 的 `.ps1` 会把字符串边界读错。
 *   - 探测是**串行 + 短超时**（默认 1.2s/次），单个端口最多打 5 个哨兵路径。
 *     本机的中转服务就是本 agent 自己的模型通路，打猛了会把自己的号池打到降权
 *     （`503 no_healthy_account`），这个坑也踩过。
 *
 * 用法：
 *   node tools/exposure-audit.mjs                 # 全量自检，人读版
 *   node tools/exposure-audit.mjs --json          # 机器可读（stdout）
 *   node tools/exposure-audit.mjs --out out\exposure.json
 *   node tools/exposure-audit.mjs --port 7863 --port 19387   # 只测指定端口
 *   node tools/exposure-audit.mjs --no-probe      # 只做静态清点，不发网络请求
 *   node tools/exposure-audit.mjs --path D:\x\auths          # 额外检查一条路径的 ACL
 *
 * 退出码：0 = 跑完（有高危不等于失败，看正文）；1 = 自检本身没跑起来（缺命令等）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import net from 'node:net'

// ────────────────────────────────────────────────────────────── 常量

/** 哨兵路径：拿它们探「这个端口是不是 HTTP、要不要认证」。只取能区分 401/200 的。 */
export const HTTP_SENTINELS = ['/', '/healthz', '/api/status', '/status', '/v1/models']

/** 这些端口是 Windows 自己的基础设施，一定不是我们要审的 HTTP 服务，跳过网络探测。 */
export const NON_HTTP_PORTS = new Set([135, 139, 445, 5040, 5357, 27036, 1900, 5353])

/** 常见代理端口。命中了就试一次「不认证能不能穿」。 */
export const PROXY_PORTS = new Set([1080, 1081, 3128, 7890, 7891, 7897, 8080, 8118, 8888, 10809, 10808, 20171])

/** 正文里出现这些词，说明 200 响应确实吐了池状态 / 额度 / 账号一类的东西，而不是一句 hello。 */
export const SENSITIVE_BODY_HINTS = [
  'healthy', 'total', 'accounts', 'account', 'uid', 'credits', 'quota', 'token',
  'balance', 'pool', 'models', 'version', 'database', 'config',
]

/** 宽泛主体：这些身份在单机场景下约等于「这台机器上任何能登录的人」。 */
export const BROAD_PRINCIPALS = [
  'everyone', 'users', 'authenticated users', 'interactive', 'nt authority\\interactive',
  'nt authority\\authenticated users', 'builtin\\users', 'creator owner',
]

/** 默认要查 ACL 的敏感文件。存在才算，不存在就跳过。 */
export function defaultSensitivePaths(env = process.env) {
  const home = homedir()
  const dsh = env.DSH_HOME || join(home, '.dsh')
  const list = [
    join(dsh, '.credentials.yaml'),
    join(dsh, 'remote-web-ui-devices.json'),
    join(dsh, 'profiles', 'desktop', 'cordis.patch.yml'),
    join(home, '.ssh', 'id_rsa'),
    join(home, '.ssh', 'id_ed25519'),
    join(home, '.aws', 'credentials'),
    join(home, '.git-credentials'),
  ]
  if (env.WB2API_DIR) list.push(join(env.WB2API_DIR, 'config.json'))
  return list.map((p) => resolve(p))
}

// ────────────────────────────────────────────────────────────── 解析器（纯函数，给自测用）

/**
 * 解析 `netsh advfirewall show allprofiles state` 的文本。
 *
 * ⚠ 踩过的坑：**netsh 的输出是本地化的，而且从管道里读出来是 OEM 代码页（简中 = GBK）**。
 * 同一台机器上，PowerShell 里跑 netsh 回英文 `Domain Profile Settings: / State OFF`，
 * 而 Node 用 pipe 抓同样的命令回的是 GBK 的 `域配置文件 设置: / 状态 OFF` —— 按 UTF-8
 * 解出来是乱码，按 `State` 找永远找不到，解析结果全是 UNKNOWN。当时的直接后果是工具
 * 报了一句**假的「防火墙都是 ON」**。所以：
 *   1. 首选 `firewallStateFromJson()` —— 走 `Get-NetFirewallProfile` 的 JSON，
 *      字段名和布尔值都不受语言影响；
 *   2. 这个函数只当兜底，而且中英两套字段名都认。
 * 返回 { domain, private, public }，值取 'ON' / 'OFF' / 'UNKNOWN'。
 */
export function parseFirewallState(text) {
  const out = { domain: 'UNKNOWN', private: 'UNKNOWN', public: 'UNKNOWN' }
  const raw = String(text)
  const HEAD = '(Domain|Private|Public|域配置文件|专用配置文件|公用配置文件|域|专用|公用|私有)'
  const STATE = '(?:State|状态)'
  const nameOf = (s) => {
    const t = s.toLowerCase()
    if (t.includes('domain') || s.includes('域')) return 'domain'
    if (t.includes('private') || s.includes('专用') || s.includes('私有')) return 'private'
    if (t.includes('public') || s.includes('公用')) return 'public'
    return null
  }
  /*
   * ⚠ 两处踩过的坑，都在这个正则里：
   *  1. 块结尾的 lookahead 里**不能写裸 `$`**。`m` 模式下 `$` 在任意行尾都成立，于是同时
   *     用了 `\s*$` 吃掉行尾之后，`([\s\S]*?)` 一上来就在空位置命中 `$` → 每段块体都是空串，
   *     解析结果永远 UNKNOWN。要表达「输入结束」只能用 `(?![\s\S])`。
   *  2. 兜底那条 `(State|状态)\s+(ON|OFF)` 的**值在第 2 组**，不是第 1 组。写成 `m[1]` 会把
   *     字面量 "STATE" 当成状态值赋给 domain —— 一个看起来像「有结果」的假结果。
   */
  const re = new RegExp(
    `^${HEAD}[^\\r\\n]*?:[^\\S\\r\\n]*\\r?\\n([\\s\\S]*?)(?=^${HEAD}[^\\r\\n]*?:|^Ok\\.|(?![\\s\\S]))`,
    'gim',
  )
  let m
  while ((m = re.exec(raw))) {
    const name = nameOf(m[1])
    if (!name) continue
    const sm = new RegExp(`${STATE}\\s+(ON|OFF)`, 'i').exec(m[2])
    if (sm) out[name] = sm[1].toUpperCase()
  }
  // 兜底：整段文本里只有零散的 "State OFF" / "状态 OFF"（块结构认不出来时）
  if (out.domain === 'UNKNOWN') {
    const any = new RegExp(`${STATE}\\s+(ON|OFF)`, 'i').exec(raw)
    if (any) out.domain = any[1].toUpperCase()
  }
  return out
}

/**
 * 解析 `Get-NetFirewallProfile | Select-Object Name,Enabled | ConvertTo-Json -Compress`。
 * 形如 `[{"Name":"Domain","Enabled":false}, ...]`。这是首选路径 —— 不依赖语言、不依赖文本排版。
 */
export function parseFirewallProfilesJson(text) {
  const out = { domain: 'UNKNOWN', private: 'UNKNOWN', public: 'UNKNOWN' }
  let parsed
  try { parsed = JSON.parse(String(text).replace(/^\uFEFF/u, '').trim()) } catch { return out }
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!row || !row.Name) continue
    const name = String(row.Name).toLowerCase()
    if (!(name in out)) continue
    out[name] = row.Enabled ? 'ON' : 'OFF'
  }
  return out
}

/**
 * 解析 `netstat -ano` 的 LISTENING 行。
 * 形如：
 *   TCP    0.0.0.0:135      0.0.0.0:0      LISTENING    988
 *   TCP    [::]:7863        [::]:0         LISTENING    1904
 *   TCP    192.168.1.32:139 0.0.0.0:0      LISTENING    4
 * 返回 [{ proto, addr, port, pid }]。
 */
export function parseNetstat(text) {
  const rows = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(TCP|TCPv6|UDP|UDPv6)\s+(\S+)\s+(\S+)\s+(LISTENING)?\s*(\d+)?\s*$/i.exec(line)
    if (!m) continue
    const state = (m[4] || '').toUpperCase()
    if (state !== 'LISTENING') continue
    const local = m[2]
    const cut = local.lastIndexOf(':')
    if (cut < 0) continue
    // IPv6 在 netstat 里写作 `[::]:19387`，把方括号去掉再交给 isNonLoopback / 报告用。
    const addr = local.slice(0, cut).replace(/^\[|\]$/g, '')
    const port = Number(local.slice(cut + 1))
    if (!Number.isFinite(port)) continue
    rows.push({ proto: m[1].toUpperCase().replace('V6', ''), addr, port, pid: Number(m[5] || 0) })
  }
  return rows
}

/** 这个监听地址是不是「局域网/任何来源都能连上」的绑定。 */
export function isNonLoopback(addr) {
  const a = String(addr).trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (!a) return false
  if (a === '0.0.0.0' || a === '::' || a === '*') return true
  if (a === '127.0.0.1' || a === '::1') return false
  if (a.startsWith('127.')) return false
  if (a.startsWith('fe80:') || a === 'ff02::1') return false // 链路本地
  return true // 明确绑到某张网卡的地址
}

/** 解析 `tasklist /FO CSV /NH` → Map<pid, name>。 */
export function parseTasklistCsv(text) {
  const map = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^"([^"]*)","([^"]*)"/.exec(line.trim())
    if (!m) continue
    const pid = Number(m[2])
    if (Number.isFinite(pid)) map.set(pid, m[1])
  }
  return map
}

/**
 * 解析 `icacls <path>` 的 ACE 行。
 * 形如：
 *   D:\exe\w\config.json BUILTIN\Administrators:(I)(F)
 *                        NT AUTHORITY\Authenticated Users:(I)(M)
 * 调用方会先把已知路径前缀剥掉，这里只需要认「主体:(权限组)」。
 * 返回 [{ principal, rights, flags }]。
 */
export function parseIcacls(text, knownPath = '') {
  const entries = []
  for (let line of String(text).split(/\r?\n/)) {
    if (knownPath && line.includes(knownPath)) line = line.split(knownPath).join(' ')
    line = line.replace(/^\s+/, '')
    if (!line || /^Successfully processed/i.test(line) || /^Failed processing/i.test(line)) continue
    // ⚠ 权限 token 里可能有逗号（icacls 把「通用读+通用执行」写成 `(GR,GE)`），
    //   所以外层这一串也要用 `[A-Za-z,]+`：只写 `[A-Za-z]+` 的话匹配会在 `(IO)` 处停下，
    //   `(GR,GE)` 整条丢掉 → 读权限被漏报成 none。
    const re = /([A-Za-z][^:()]*?):((?:\([A-Za-z,]+\))+)/g
    let m
    while ((m = re.exec(line))) {
      const principal = m[1].trim().replace(/\s{2,}/g, ' ')
      if (!principal || principal.length > 80) continue
      if (!/[\\]|^Everyone$|^Users$|^INTERACTIVE$/i.test(principal)) continue
      // 权限 token 里可能有逗号：icacls 把「通用读+通用执行」写成 `(GR,GE)`，
      // 老版本正则只认 `[A-Za-z]+` 会把它整条丢掉 → 读权限被漏报成 none。
      const tokens = m[2].match(/\(([A-Za-z,]+)\)/g)?.map((t) => t.slice(1, -1).toUpperCase()) ?? []
      entries.push({
        principal,
        flags: tokens.filter((t) => ['I', 'OI', 'CI', 'IO', 'NP'].includes(t)),
        rights: tokens.join(''),
      })
    }
  }
  return entries
}

/** 这个主体算不算「宽泛」（单机语境下约等于任何人）。 */
export function isBroadPrincipal(principal) {
  const p = String(principal).toLowerCase().trim()
  return BROAD_PRINCIPALS.some((b) => p === b || p.endsWith('\\' + b))
}

/**
 * 把 icacls 的权限串折成 read / write / full 三档。
 * icacls 的权限字母：F=完全, M=修改, RX=读取+执行, R=只读, W=写, D=删除…
 * 注意各条 flag（I 继承来的 / OI,CI 容器对象继承 / IO 仅继承给子项 / NP 不传播）本身不带权限字母，
 * 所以不会污染判定：`IOICIIO` 这种「只继承、本身没权限」的会正确落到 none。
 */
export function rightsLevel(rights) {
  const r = String(rights).toUpperCase()
  if (r.includes('F') || r.includes('M')) return 'full'
  if (r.includes('W') || r.includes('D')) return 'write'
  if (r.includes('RX') || r.includes('R')) return 'read'
  return 'none'
}

/**
 * 一条 ACL 条目的人话描述。**要区分「对本对象生效」和「只继承给子项」** ——
 * `IO`（Inherit Only）表示这条 ACE 不作用于当前对象，只作用于里面新建的子项。
 * 对目录来说风险一样（子文件全部敞开），但说成「这个目录能被改写」是不准确的。
 */
export function describeAclEntry(entry) {
  const level = rightsLevel(entry.rights)
  const inheritOnly = Array.isArray(entry.flags) && entry.flags.includes('IO')
  const label = { full: 'full', write: 'write', read: 'read', none: 'none' }[level]
  const scope = inheritOnly ? '（仅继承给子项，不作用于本对象）' : ''
  return `${entry.principal} → ${entry.rights}（${label}）${scope}`
}

/**
 * 把一组 ACL 条目折成判定。**关键区分**：`IO`（inherit-only）的 ACE 不作用于当前对象，
 * 只作用于里面新建的子项 —— 对目录来说风险等价（里面的文件全都敞开），但话要说准。
 */
export function aclVerdict(acl) {
  const list = Array.isArray(acl) ? acl : []
  const broad = list.filter((e) => isBroadPrincipal(e.principal) && rightsLevel(e.rights) !== 'none')
  const pick = (arr, levels) => arr.filter((e) => levels.includes(rightsLevel(e.rights)))
  const direct = broad.filter((e) => !(e.flags || []).includes('IO'))
  const inherited = broad.filter((e) => (e.flags || []).includes('IO'))
  const RW = ['read', 'write', 'full']
  const W = ['write', 'full']
  return {
    broad,
    direct,
    inherited,
    directReadable: pick(direct, RW),
    directWritable: pick(direct, W),
    inheritedReadable: pick(inherited, RW),
    inheritedWritable: pick(inherited, W),
  }
}

/**
 * 给一次 HTTP 哨兵探测定性。
 * 返回 'open'（不认证就能读）/ 'protected'（401/403，做对了）/ 'no-surface'（全 404）/
 *      'not-http'（连不上）/ 'error'。
 */
export function classifyHttpProbe(results) {
  const live = results.filter((r) => r.status > 0)
  if (!live.length) return 'not-http'
  if (live.some((r) => r.status === 200 || r.status === 204)) return 'open'
  if (live.some((r) => r.status === 401 || r.status === 403)) return 'protected'
  if (live.every((r) => r.status === 404)) return 'no-surface'
  return 'error'
}

/** 200 响应体像不像真的吐了状态/额度。 */
export function bodyLooksSensitive(body) {
  const b = String(body || '').toLowerCase()
  if (!b) return false
  let hits = 0
  for (const h of SENSITIVE_BODY_HINTS) if (b.includes(h)) hits++
  return hits >= 2
}

/**
 * 抹掉文本里的密钥/令牌再拿去打印或落盘。
 *
 * 这条纪律来自模块那句「宁可说这一步我验不了，也不要给没有证据的保证」的反面：
 * **审计报告自己不能变成泄漏渠道**。探测到的响应体是别人的、不可控的，
 * 万一某个服务在 200 里回吐了完整 key，我们原样写进 `out/exposure.json` 就等于
 * 把密钥抄了一份到工作区（而工作区可能在 git 里）。
 * 只保留前缀与长度，够用来指认，不够用来使用。
 */
export function redactSecrets(text) {
  return String(text ?? '')
    // 常见前缀式密钥：sk- / g_ / ghp_ / glpat- / xoxb- / AKIA / eyJ(JWT)
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/gu, (m) => `${m.slice(0, 3)}…（已抹掉 ${m.length} 字符）`)
    .replace(/\b(g|ghp|gho|glpat|xoxb|xoxp)_[A-Za-z0-9_-]{8,}/gu, (m) => `${m.slice(0, 2)}…（已抹掉 ${m.length} 字符）`)
    .replace(/\bAKIA[0-9A-Z]{12,}/gu, (m) => `AKIA…（已抹掉 ${m.length} 字符）`)
    .replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, (m) => `eyJ…（已抹掉 ${m.length} 字符）`)
    // Bearer <token> / "apiKey": "xxxx" / accessToken=xxxx
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gu, '$1…（已抹掉）')
    .replace(
      /("(?:api_?key|access_?token|refresh_?token|secret|password)"\s*:\s*")([^"]{8,})(")/giu,
      (m, a, b, c) => `${a}…（已抹掉 ${b.length} 字符）${c}`,
    )
}

// ────────────────────────────────────────────────────────────── 系统探测

function run(cmd, args, timeout = 20000) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    if (err && typeof err.stdout === 'string' && err.stdout) return err.stdout
    return null
  }
}

/**
 * 拿三个防火墙 profile 的开关状态。**首选 PowerShell 的 JSON** —— `Get-NetFirewallProfile`
 * 的字段名（`Name` / `Enabled`）和布尔值都不随系统语言变化，输出还是纯 ASCII。
 * netsh 的文本只当兜底（见 `parseFirewallState` 的坑）。
 * 两条路都拿不到时返回全 UNKNOWN —— **调用方必须把 UNKNOWN 当成「没验出来」，不许当成通过**。
 */
export function firewallState() {
  const json = run('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Get-NetFirewallProfile | Select-Object Name,Enabled | ConvertTo-Json -Compress',
  ])
  if (json) {
    const parsed = parseFirewallProfilesJson(json)
    if (parsed.domain !== 'UNKNOWN') return { ...parsed, raw: json.trim(), source: 'Get-NetFirewallProfile' }
  }
  const raw = run('netsh', ['advfirewall', 'show', 'allprofiles', 'state'])
  if (!raw) return { domain: 'UNKNOWN', private: 'UNKNOWN', public: 'UNKNOWN', raw: null, source: null }
  return { ...parseFirewallState(raw), raw, source: 'netsh' }
}

/**
 * 由防火墙状态折出一条发现项。
 *
 * ★★ 这是整个工具最容易被写错的地方，也是**真实踩过的坑**：早先的版本写成
 * `if (有 OFF) {高危} else {「三个 profile 都是 ON」——别动}`。只要不是 OFF 就落进 else，
 * 于是 `UNKNOWN`（解析失败）被当成「都是 ON」报了出去 —— 一个**假的「已做对」**。
 * 那一次的直接原因是 netsh 的本地化输出没解析出来，但真正的 bug 是这个二分法本身。
 * 现在强制三态：有 OFF → 高危；三个都 ON → 已做对；**其余（含 UNKNOWN）→ 低危「验不了」**。
 * 这正是模块里「区分实测到的和推断的，宁可说这一步我验不了」那条原则的落点。
 */
export function firewallFinding(fw) {
  const triple = `Domain=${fw.domain} Private=${fw.private} Public=${fw.public}`
  const source = fw.source ? `（取自 ${fw.source}）` : ''
  const off = ['domain', 'private', 'public'].filter((k) => fw[k] === 'OFF')
  const on = ['domain', 'private', 'public'].filter((k) => fw[k] === 'ON')
  if (off.length) {
    return {
      id: 'firewall-off',
      severity: 'high',
      title: `Windows 防火墙 ${off.map((k) => k.toUpperCase()).join(' / ')} 是关的（三个 profile 里关了 ${off.length} 个）`,
      detail:
        '防火墙关掉之后，下面每一个绑在 0.0.0.0 / :: 上的端口，对同网段（本机一般是一个 /24）'
        + '就是敞开的。本机服务大多没有登录体系，只有一把共享密钥。',
      evidence: `${triple}${source}`,
      fix: 'netsh advfirewall set allprofiles state on\n'
        + '# 然后只给确实要对外的那几个端口开入站规则，其余默认拦掉\n'
        + '# netsh advfirewall firewall add rule name="wb2api" dir=in action=allow protocol=TCP localport=7863 remoteip=LocalSubnet',
    }
  }
  if (on.length === 3) {
    return {
      id: 'firewall-on',
      severity: 'ok',
      title: 'Windows 防火墙三个 profile 都是 ON',
      detail: '别动。下面这些非回环绑定仍然要对一遍入站规则，但默认拦截已经生效。',
      evidence: `${triple}${source}`,
    }
  }
  return {
    id: 'firewall-unknown',
    severity: 'low',
    title: '防火墙状态没验出来 —— 不许当成通过',
    detail:
      '没拿到任何一个 profile 的确定状态，所以「入站默认是拦还是放」这一步是**未知**，'
      + '下面那些非回环绑定的真实暴露程度也是未知。别把这条读成「没事」。',
    evidence: `${triple}${source}（换一条路自己确认：Get-NetFirewallProfile | Select Name,Enabled）`,
    fix: 'powershell -NoProfile -Command "Get-NetFirewallProfile | Select-Object Name,Enabled"\n'
      + '# 或者：netsh advfirewall show allprofiles state',
  }
}

export function listeningSockets() {  const raw = run('netstat', ['-ano'])
  if (!raw) return []
  return parseNetstat(raw)
}

export function processTable() {
  const raw = run('tasklist', ['/FO', 'CSV', '/NH'])
  return raw ? parseTasklistCsv(raw) : new Map()
}

/** 拿几个 PID 的可执行文件路径。走 PowerShell 一次批量取，取不到就返回空 Map。 */
export function processPaths(pids, timeout = 25000) {
  const out = new Map()
  if (!pids.length) return out
  const filter = pids.map((p) => `ProcessId=${p}`).join(' or ')
  const raw = run('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "${filter}" | ` +
    'Select-Object ProcessId,Name,ExecutablePath | ConvertTo-Json -Compress',
  ], timeout)
  if (!raw) return out
  try {
    const parsed = JSON.parse(raw.trim())
    for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
      if (row && row.ProcessId) out.set(Number(row.ProcessId), String(row.ExecutablePath || ''))
    }
  } catch { /* 输出不是 JSON 就算了 */ }
  return out
}

export function aclOf(path) {
  const raw = run('icacls', [path])
  if (!raw) return null
  return parseIcacls(raw, path)
}

// ────────────────────────────────────────────────────────────── 网络探测（只读、串行、短超时）

async function httpProbe(port, timeoutMs) {
  const results = []
  for (const path of HTTP_SENTINELS) {
    let rec = { path, status: 0, bytes: 0, body: '', server: '' }
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = (await res.text().catch(() => '')).slice(0, 4000)
      rec = {
        path,
        status: res.status,
        bytes: Buffer.byteLength(body),
        body,
        server: res.headers.get('server') || '',
        service: res.headers.get('x-service') || '',
      }
    } catch { /* 连不上 / 超时：status 留 0 */ }
    results.push(rec)
    if (rec.status > 0 && rec.status !== 404) break // 已经定性了，别接着打
  }
  return results
}

/** 试一次「不认证能不能穿这个代理」。只读，只发一个请求。 */
function proxyProbe(port, timeoutMs = 3000) {
  return new Promise((resolveP) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let buf = ''
    let done = false
    const finish = (verdict, head) => {
      if (done) return
      done = true
      try { sock.destroy() } catch { /* ignore */ }
      resolveP({ verdict, head: (head || '').slice(0, 400) })
    }
    sock.setTimeout(timeoutMs, () => finish('timeout', buf))
    sock.on('error', (e) => finish('error:' + e.code, ''))
    sock.on('connect', () => {
      sock.write(
        'GET http://www.gstatic.com/generate_204 HTTP/1.1\r\n' +
        'Host: www.gstatic.com\r\nProxy-Connection: close\r\n\r\n',
      )
    })
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1')
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(buf)
      if (!m) return
      if (/proxy-authenticate/i.test(buf)) return finish('protected', buf)
      finish('open', buf)
    })
  })
}

// ────────────────────────────────────────────────────────────── 报告

export const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, ok: 3, info: 4 }
export const SEVERITY_LABEL = { high: '高危', medium: '中危', low: '低危', ok: '已做对', info: '说明' }

export function summarize(findings) {
  const counts = { high: 0, medium: 0, low: 0, ok: 0, info: 0 }
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1
  return counts
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
}

function parseArgs(argv) {
  const opt = { json: false, out: '', probe: true, ports: [], paths: [], timeout: 1200 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opt.json = true
    else if (a === '--no-probe') opt.probe = false
    else if (a === '--out') opt.out = argv[++i] || ''
    else if (a === '--port') opt.ports.push(Number(argv[++i]))
    else if (a === '--path') opt.paths.push(argv[++i] || '')
    else if (a === '--timeout') opt.timeout = Number(argv[++i]) || 1200
    else if (a === '-h' || a === '--help') opt.help = true
  }
  return opt
}

const HELP = `本机暴露面自检

  node tools/exposure-audit.mjs [选项]

  --json            机器可读输出（stdout）
  --out <file>      同时写一份 JSON
  --no-probe        只做静态清点，不发任何网络请求
  --port <n>        只探测指定端口（可重复）
  --path <p>        额外检查一条路径的 ACL（可重复）
  --timeout <ms>    单次 HTTP 探测超时（默认 1200）
`

async function main() {
  const opt = parseArgs(process.argv.slice(2))
  if (opt.help) { process.stdout.write(HELP); return 0 }

  const findings = []
  const fw = firewallState()
  const listeners = listeningSockets()
  const procs = processTable()
  const seenPorts = [...new Set(listeners.map((l) => l.port))]
  const nonLoop = listeners.filter((l) => isNonLoopback(l.addr))
  const nonLoopPorts = [...new Set(nonLoop.map((l) => l.port))]
  const pids = [...new Set(nonLoop.map((l) => l.pid).filter(Boolean))]
  const paths = processPaths(pids)

  // ── 1. 防火墙
  findings.push(firewallFinding(fw))

  // ── 2. 监听面
  findings.push({
    id: 'listeners',
    severity: 'info',
    title: `非回环监听 ${nonLoopPorts.length} 个（去重后端口）`,
    detail: nonLoop
      .filter((l, i, arr) => arr.findIndex((x) => x.port === l.port) === i)
      .map((l) => {
        const name = procs.get(l.pid) || '?'
        const exe = paths.get(l.pid) || ''
        return `:${l.port} ${name} (pid ${l.pid})${exe ? ' — ' + exe : ''}`
      }),
    evidence: `netstat -ano LISTENING，去掉 127.0.0.1 / ::1 / fe80::`,
  })

  // ── 3. 服务目录下的配置文件（按进程路径自动发现）
  // 先只收集，不在这里下结论 —— 判定放到第 4 节，按**实际 ACL** 给严重度。
  const serviceDirs = new Set()
  for (const exe of paths.values()) if (exe) serviceDirs.add(dirname(exe))
  const discoveredServiceConfigs = []
  for (const dir of serviceDirs) {
    const owners = [...paths.entries()]
      .filter(([, v]) => v && dirname(v) === dir)
      .map(([k]) => procs.get(k) || k)
      .join(', ')
    for (const cand of ['config.json', 'auths', '.env', 'credentials.json']) {
      const p = join(dir, cand)
      if (existsSync(p)) discoveredServiceConfigs.push({ path: p, kind: cand, owners })
    }
  }

  // ── 4. 敏感路径 ACL（默认清单 + 命令行指定 + 第 3 节自动发现的服务配置）
  const sensitive = [...new Set([
    ...defaultSensitivePaths(),
    ...opt.paths.filter(Boolean).map((p) => resolve(p)),
  ])]
  for (const p of sensitive) {
    if (!existsSync(p)) continue
    const isDir = statSync(p).isDirectory()
    const acl = aclOf(p)
    if (!acl) continue
    const v = aclVerdict(acl)
    const exposed = [...v.directWritable, ...v.directReadable, ...v.inheritedWritable, ...v.inheritedReadable]
    findings.push({
      id: `acl:${p}`,
      severity: v.directWritable.length || v.inheritedWritable.length
        ? 'high'
        : exposed.length ? 'medium' : 'ok',
      title: v.directWritable.length
        ? `凭据可被普通用户改写：${p}`
        : v.directReadable.length
          ? `凭据可被普通用户读取：${p}`
          : exposed.length
            ? `凭据所在目录会把宽泛权限继承给子项：${p}`
            : `凭据 ACL 收得很紧：${p}`,
      detail: isDir ? '目录，逐文件权限继承自这里。' : '文件。',
      evidence: acl.map(describeAclEntry),
      fix: exposed.length
        ? `icacls "${p}" /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)"`
        : '不用动。',
    })
  }

  // ── 4b. 服务目录里自动发现的配置文件 —— 严重度由**实际 ACL** 决定。
  //   ACL 敞开就是高危（里面的明文密钥/令牌任何已认证用户都能拿走）；ACL 收得紧才算低危提示。
  for (const item of discoveredServiceConfigs) {
    const isDir = statSync(item.path).isDirectory()
    const acl = aclOf(item.path) || []
    const v = aclVerdict(acl)
    const exposed = [...v.directWritable, ...v.directReadable, ...v.inheritedWritable, ...v.inheritedReadable]
    const writable = v.directWritable.length > 0
    const inheritedOnly = !writable && v.inheritedWritable.length > 0
    const readable = !writable && !inheritedOnly && exposed.length > 0
    const what = item.kind === 'auths'
      ? '这是一个目录，通常放每个上游账号的令牌；中转类服务的令牌一般是明文 JSON。'
      : '中转类服务的共享密钥一般就明文写在这里，而且没有任何权限分组概念。'
    findings.push({
      id: `service-config:${item.path}`,
      severity: exposed.length ? 'high' : 'low',
      title: writable
        ? `中转服务的密钥文件可被普通用户改写：${item.path}`
        : inheritedOnly
          ? `中转服务的密钥目录把可写权限继承给里面每个文件：${item.path}`
          : readable
            ? `中转服务的密钥文件可被普通用户读取：${item.path}`
            : `服务目录里有配置文件（ACL 收得紧）：${item.path}`,
      detail: what + (exposed.length ? '' : ' ACL 已经收了，但文件本身还是明文，注意别整体拷走。'),
      evidence: [
        `发现于进程 ${item.owners} 的可执行文件同目录`,
        isDir ? '目录' : '文件',
        ...acl.map(describeAclEntry),
      ],
      fix: exposed.length
        ? `icacls "${item.path}" /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)"\n`
          + '# 只留 SYSTEM 与 Administrators，去掉 Users / Authenticated Users'
        : '不用动。',
    })
  }

  // ── 5. HTTP 无认证面 + 开放代理
  const probePorts = opt.ports.filter(Number.isFinite).length
    ? [...new Set(opt.ports.filter(Number.isFinite))]
    : nonLoopPorts
  if (opt.probe) {
    for (const port of probePorts) {
      const name = procs.get(nonLoop.find((l) => l.port === port)?.pid) || '?'
      const isInfra = NON_HTTP_PORTS.has(port) || port >= 49152
      let results = []
      if (!isInfra) results = await httpProbe(port, opt.timeout)
      const verdict = isInfra ? 'skipped' : classifyHttpProbe(results)
      const openRec = results.find((r) => r.status === 200 || r.status === 204)
      const sensitiveBody = openRec ? bodyLooksSensitive(openRec.body) : false

      if (verdict === 'open') {
        findings.push({
          id: `http-open:${port}`,
          severity: sensitiveBody ? 'high' : 'medium',
          title: `:${port} ${name} 不认证就能读到东西（${openRec.path} → ${openRec.status}）`,
          detail: sensitiveBody
            ? '响应体里有池状态 / 额度 / 账号一类的字段，等于把服务内部状态公开了。'
            : '能读到响应，但看不出敏感字段，可能是健康检查页。',
          evidence: redactSecrets(openRec.body.replace(/\s+/g, ' ').slice(0, 240)) || '(空正文)',
          fix: '源码里给这条路由加上和其他路由同一套鉴权中间件；'
            + '或者只监听 127.0.0.1（把 :port 改成 127.0.0.1:port）走本机/隧道访问。',
        })
      } else if (verdict === 'protected') {
        findings.push({
          id: `http-protected:${port}`,
          severity: 'ok',
          title: `:${port} ${name} 有鉴权（${results.find((r) => r.status === 401 || r.status === 403)?.status}）`,
          detail: '别动这条。要担心的是那把密钥本身怎么保管 —— 见下面 ACL 那几条。',
          evidence: results.filter((r) => r.status > 0).map((r) => `${r.path} → ${r.status}`).join(' | '),
        })
      } else if (verdict === 'no-surface' || (verdict === 'not-http' && !isInfra)) {
        findings.push({
          id: `http-none:${port}`,
          severity: 'info',
          title: `:${port} ${name} 没探到 HTTP 面`,
          detail: verdict === 'no-surface' ? '哨兵路径全 404。' : '连不上或不认 HTTP。',
          evidence: results.map((r) => `${r.path} → ${r.status || 'E'}`).join(' | ') || '(跳过)',
        })
      }

      if (PROXY_PORTS.has(port)) {
        const pr = await proxyProbe(port, Math.max(opt.timeout, 3000))
        if (pr.verdict === 'open') {
          findings.push({
            id: `open-proxy:${port}`,
            severity: 'high',
            title: `:${port} ${name} 是不认证的开放代理`,
            detail: '同网段任何人把它填进系统代理，流量就走你这条出口（通常是你的机场节点）。'
              + '流量配额与出口 IP 都算在你这儿。',
            evidence: pr.head.split(/\r?\n/)[0],
            fix: '在代理软件里给混合端口开认证，或者把监听地址从 0.0.0.0 改成 127.0.0.1。',
          })
        } else if (pr.verdict === 'protected') {
          findings.push({
            id: `proxy-protected:${port}`,
            severity: 'ok',
            title: `:${port} ${name} 代理有认证`,
            detail: '别动。',
            evidence: pr.head.split(/\r?\n/).slice(0, 4).join(' | '),
          })
        }
      }
    }
  }

  // ── 输出
  const sorted = sortFindings(findings)
  const counts = summarize(sorted)
  const report = {
    generatedAt: new Date().toISOString(),
    host: process.env.COMPUTERNAME || '',
    firewall: { domain: fw.domain, private: fw.private, public: fw.public },
    nonLoopbackPorts: nonLoopPorts,
    allListeningPorts: seenPorts,
    probePorts,
    counts,
    findings: sorted,
  }

  if (opt.out) {
    const file = resolve(opt.out)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(report, null, 2), 'utf8')
  }

  if (opt.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    return 0
  }

  const line = (s = '') => process.stdout.write(s + '\n')
  line()
  line('本机暴露面自检')
  line('='.repeat(64))
  line(`防火墙：Domain=${fw.domain}  Private=${fw.private}  Public=${fw.public}`)
  line(`非回环监听端口（${nonLoopPorts.length}）：${nonLoopPorts.join(', ') || '无'}`)
  line(`高危 ${counts.high} · 中危 ${counts.medium} · 低危 ${counts.low} · 已做对 ${counts.ok}`)
  line('='.repeat(64))
  for (const f of sorted) {
    line()
    line(`[${SEVERITY_LABEL[f.severity]}] ${f.title}`)
    if (f.detail) {
      for (const d of Array.isArray(f.detail) ? f.detail : [f.detail]) line(`  ${d}`)
    }
    if (f.evidence) {
      const ev = Array.isArray(f.evidence) ? f.evidence : [f.evidence]
      for (const e of ev) line(`  证据：${e}`)
    }
    if (f.fix && f.severity !== 'ok' && f.severity !== 'info') {
      for (const fx of String(f.fix).split('\n')) line(`  修复：${fx}`)
    }
  }
  line()
  if (opt.out) line(`JSON 已写入：${resolve(opt.out)}`)
  return 0
}

// 只有直接执行时才跑 main（被 import 做自测时不跑）
const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href
if (invokedDirectly || process.argv[1]?.endsWith('exposure-audit.mjs')) {
  main().then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(`[exposure-audit] 自检没跑起来：${err && err.stack ? err.stack : err}\n`)
    process.exit(1)
  })
}
