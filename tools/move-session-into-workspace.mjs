// ============================================================================
// move-session-into-workspace.mjs —— 把一条已存在的会话挂进指定工作区（在线，不用重启）
//
// 什么时候用：会话日志修好了、宿主也认得它，但侧栏把它放在「未分组」里，
// 而它本该属于某个工作区分组。根因是工作区台账（workspace.json）里没有它：
//   · `attachSession` 全库只有 3 个调用点（dsh-api-session-controller/lib/index.js:702
//     的 session.create、:830 的 session.fork、dsh-webhook/lib/index.js:179 的新建会话），
//     全部是「新会话」路径；老会话没人收养。
//   · 启动期 bootstrap（dsh-workspace/lib/index.js:756-830，尤其 :801-:803 的 historical 前插）
//     会按 header.cwd 把未记账的历史会话补回对应工作区 —— 但那要宿主重启，且
//     `[Service.init]` :385 只在 `!state.initialized` 时跑。
// 在线做法：`session.create` 支持「收养已存在的会话」——
//   dsh-api-session-controller/lib/index.js:688  const sessionId = request.sessionId ?? brandString(`session-${randomUUID()}`)
//   :697  adopted = await this.agents.ensureSession(sessionId, cwd, request.sessionId !== void 0, request.agentPreset)
//   :701-702  if (workspace !== void 0) await workspace.attachSession(sessionId)
// 带 sessionId 调一次，宿主当场把这条会话前插进目标工作区的 sessionIds 并落盘。
//
// 传输（HTTP POST，不是 WebSocket）：
//   POST http://127.0.0.1:<port>/api/session/create
//   content-type: application/json
//   cookie: dsh-auth-<base64url(sha256(authority))>=v1.<base64url(payload)>.<base64url(HMAC-SHA256(secret, body))>
//   body:   { "type":"client-request", "rpcId":"<任意字符串>", "method":"session/create",
//             "payload": { "args": { "request": { "workspaceId":"...", "sessionId":"..." } } } }
//   回包:   { "type":"server-response", "rpcId":"...", "result": { "ok":true, "value": { "sessionId":"...", "agentPreset":"..." } } }
//
// 鉴权关键点（dsh-client-connection/lib/index.js）：
//   · 403 来自 isTrustedApiRequest（:210-219）：Host 必须是 loopback 或受信主机；带 Origin 时必须同源。
//   · 401 来自 browserAuth.isAuthenticated（:433-443）：要上面那条 HMAC cookie，
//     payload 形状 { version:1, authority, issuedAt, expiresAt }（:322），authority 必须与 Host 头逐字一致。
//   · 签名密钥是持久化的：.dsh/.credentials.yaml 里 records['client-connection/browser-session'].payload.secret
//     （:223 的 AUTH_RECORD_KEY、:325-341 的 initializeSecret）—— 所以本机进程能自签 cookie，
//     不需要 launch token（那个只活在进程内存里，:244-250）。
//
// 用法：
//   node tools\move-session-into-workspace.mjs --session session-4456f5e0-... --workspace ee6ecb56-...
//   可选：--url http://127.0.0.1:19387  --credentials <path>  --dry
//   退出码：0 = 宿主回 ok:true；1 = 鉴权预检或调用失败；2 = 参数不全
// ============================================================================

import { readFileSync } from 'node:fs'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DEFAULT_URL = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:19387'

/** 解析命令行；只认长选项，缺值即报错。 */
export function parseMoveArgs(argv) {
  const out = { url: DEFAULT_URL, credentials: join(DEFAULT_HOME, '.credentials.yaml'), dry: false }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    const value = argv[i + 1]
    if (key === '--session') { out.sessionId = value; i++ } else if (key === '--workspace') { out.workspaceId = value; i++ } else if (key === '--url') { out.url = value; i++ } else if (key === '--credentials') { out.credentials = value; i++ } else if (key === '--dry') { out.dry = true } else if (key === '--help' || key === '-h') { out.help = true }
  }
  return out
}

/** base64url（无 padding）—— 宿主 cookie 的编码就是这个。 */
export const base64url = (buffer) => Buffer.from(buffer).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')

/** 从 .credentials.yaml 里取出 browser-session 的签名密钥（必须是 32 字节）。 */
export function readSigningSecret(file) {
  const text = readFileSync(file, 'utf8')
  const anchor = text.indexOf('client-connection/browser-session:')
  if (anchor < 0) throw new Error(`凭据文件里没有 client-connection/browser-session 记录：${file}`)
  const match = /^\s*secret:\s*(\S+)\s*$/mu.exec(text.slice(anchor))
  if (match === null) throw new Error(`凭据记录里没有 secret 字段：${file}`)
  const secret = Buffer.from(match[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64')
  if (secret.byteLength !== 32) throw new Error(`secret 不是 32 字节（实际 ${secret.byteLength}）：${file}`)
  return secret
}

/** 造一条宿主认可的浏览器会话 cookie；authority 必须与请求的 Host 头逐字一致。 */
export function buildCookie(secret, authority, lifetimeMs = 3600_000) {
  const issuedAt = Date.now()
  const payload = { version: 1, authority, issuedAt, expiresAt: issuedAt + lifetimeMs }
  const body = base64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const signature = base64url(createHmac('sha256', secret).update(body).digest())
  const name = 'dsh-auth-' + base64url(createHash('sha256').update(authority).digest())
  return { name, value: `v1.${body}.${signature}` }
}

/** 发一条 Connection RPC：POST /api/<method>，信封见文件头。 */
export async function callRpc(baseUrl, cookie, method, payload) {
  const rpcId = randomUUID()
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `${cookie.name}=${cookie.value}`
    },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload })
  })
  const text = await response.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: response.status, rpcId, body }
}

/** 把一条已存在会话挂进一个工作区；返回宿主的回包。 */
export async function moveSessionIntoWorkspace({ url, credentials, workspaceId, sessionId }) {
  const authority = new URL(url).host
  const secret = readSigningSecret(credentials)
  const cookie = buildCookie(secret, authority)
  const payload = { args: { request: { workspaceId, sessionId } } }
  const probe = await callRpc(url, cookie, 'probe/nonexistent', {})
  if (probe.status !== 404) throw new Error(`鉴权预检失败：POST /api/probe/nonexistent → HTTP ${probe.status}（期望 404）`)
  return callRpc(url, cookie, 'session/create', payload)
}

/* 只有被直接运行时才走 CLI；被 import 时什么都不做。 */
if (process.argv[1] !== undefined && import.meta.url === new URL(`file:///${process.argv[1].replaceAll('\\', '/')}`).href) {
  const args = parseMoveArgs(process.argv.slice(2))
  if (args.help || args.sessionId === undefined || args.workspaceId === undefined) {
    console.log('用法：node tools\\move-session-into-workspace.mjs --session <会话id> --workspace <工作区id> [--url http://127.0.0.1:19387] [--credentials <path>] [--dry]')
    process.exit(args.help ? 0 : 2)
  }
  console.log(`目标宿主：${args.url}`)
  console.log(`调用端点：session/create`)
  console.log(`参数：${JSON.stringify({ args: { request: { workspaceId: args.workspaceId, sessionId: args.sessionId } } })}`)
  if (args.dry) {
    console.log('\n--dry 指定，未发送请求。')
    process.exit(0)
  }
  const result = await moveSessionIntoWorkspace(args)
  console.log(`\nHTTP ${result.status}（rpcId ${result.rpcId}）`)
  console.log(JSON.stringify(result.body, null, 2))
  process.exit(result.status === 200 && result.body?.result?.ok === true ? 0 : 1)
}
