#!/usr/bin/env node
/**
 * gui-shot.mjs —— 真开一次 DSH GUI，点侧栏那颗「破甲 DSH」按钮，确认面板真的画出来了，再截图。
 *
 * 为什么不用 `chrome --screenshot` 一把梭：
 *   1) `--virtual-time-budget` 在有长连接（流式会话）的页面上永远不会到点，浏览器不退出；
 *   2) 不带虚拟时间时它只在 load 事件那一刻截图 —— 那时插件可能刚挂上按钮，
 *      面板还没点开，截出来是「没有面板」的假象（第一版就踩了这个坑）。
 * 所以这里改用 CDP 真驱动：等到按钮出现 → 真点一下 → 等面板渲染并拿到正文 → 才截图。
 * 只用 Node 内置能力（child_process / fetch / WebSocket），不需要 puppeteer / playwright。
 *
 * 用法：
 *   node tools/gui-shot.mjs --url "http://127.0.0.1:50122/?token=…" --out shot.png
 * 参数：
 *   --url        DSH GUI 的启动地址（带 token 的那条）
 *   --out        截图输出路径（默认 ./gui-shot.png）
 *   --chrome     浏览器可执行文件（默认自动找 Chrome / Edge）
 *   --timeout    每一步的等待上限，毫秒（默认 60000）
 *   --keep       保留临时浏览器 profile（默认删）
 * 退出码：0 = 面板确认出现且截图成功；1 = 有一步没达到预期。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* ────────────────────────────── 参数 ────────────────────────────── */

function parseArgs(argv) {
  const out = { out: 'gui-shot.png', timeout: 60000, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--keep') {
      out.keep = true
      continue
    }
    if (key.startsWith('--')) {
      const name = key.slice(2)
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${key} 缺参数`)
      out[name] = value
      i += 1
    }
  }
  if (!out.url) throw new Error('必须给 --url')
  out.timeout = Number(out.timeout) || 60000
  return out
}

function findBrowser(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`找不到浏览器：${explicit}`)
    return explicit
  }
  const candidates = [
    process.env['PROGRAMFILES'] ? join(process.env['PROGRAMFILES'], 'Google/Chrome/Application/chrome.exe') : '',
    process.env['PROGRAMFILES(X86)'] ? join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe') : '',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '',
    process.env['PROGRAMFILES'] ? join(process.env['PROGRAMFILES'], 'Microsoft/Edge/Application/msedge.exe') : '',
    process.env['PROGRAMFILES(X86)'] ? join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe') : '',
  ].filter(Boolean)
  const hit = candidates.find((item) => existsSync(item))
  if (!hit) throw new Error('没找到 Chrome / Edge，可用 --chrome 指定')
  return hit
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ────────────────────────────── CDP 小客户端 ────────────────────────────── */

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(`${message.error.message}（code ${message.error.code}）`))
        else resolve(message.result)
      }
    })
  }

  send(method, params = {}) {
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`${method} 超时`))
        }
      }, 30000)
    })
  }

  /** 在页面里跑一段表达式，返回它的值（JSON 化）。 */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression: `(() => { ${expression} })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      throw new Error(`页面里执行出错：${result.exceptionDetails.text ?? '未知'} ${result.exceptionDetails.exception?.description ?? ''}`)
    }
    return result.result?.value
  }

  /** 反复跑到表达式返回真值，或者超时。 */
  async waitFor(expression, { timeout, label }) {
    const deadline = Date.now() + timeout
    let last
    while (Date.now() < deadline) {
      last = await this.evaluate(expression)
      if (last) return last
      await sleep(250)
    }
    throw new Error(`等「${label}」超时，最后一次取到：${JSON.stringify(last)}`)
  }
}

async function waitPortFile(profile, timeout) {
  const file = join(profile, 'DevToolsActivePort')
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const [port] = readFileSync(file, 'utf8').split('\n')
      if (port && Number(port) > 0) return Number(port)
    }
    await sleep(150)
  }
  throw new Error('浏览器没写出 DevToolsActivePort（没起来？）')
}

async function waitTarget(port, timeout) {
  const deadline = Date.now() + timeout
  let last = '（还没请求过）'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = await response.json()
      const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl)
      if (page) return page
      last = JSON.stringify(list.map((item) => item.type))
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(250)
  }
  throw new Error(`等页面 target 超时：${last}`)
}

/* ────────────────────────────── 主流程 ────────────────────────────── */

const args = parseArgs(process.argv.slice(2))
const browser = findBrowser(args.chrome)
const profile = args['user-data-dir'] ?? mkdtempSync(join(tmpdir(), 'pojia-shot-'))
const steps = []
const record = (ok, text) => {
  steps.push({ ok, text })
  console.log(`    ${ok ? 'OK ' : '×  '} ${text}`)
}

let child
let cdp
let exitCode = 1
try {
  console.log(`    浏览器：${browser}`)
  child = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--window-size=1500,950',
      args.url,
    ],
    { stdio: 'ignore', windowsHide: true },
  )

  const port = await waitPortFile(profile, args.timeout)
  record(true, `CDP 端口：${port}`)

  const target = await waitTarget(port, args.timeout)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连不上')), { once: true })
  })
  cdp = new Cdp(socket)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  record(true, `已连上页面：${target.url.slice(0, 90)}`)

  /* 1) DSH 外壳起来了没有 —— 侧栏出现 */
  await cdp.waitFor("return !!document.querySelector('[data-slot=\"sidebar\"]')", {
    timeout: args.timeout,
    label: 'DSH 侧栏',
  })
  record(true, 'DSH 外壳已渲染（侧栏在）')

  /* 1b) 顺手关掉 DSH 自己的「预览版说明」弹窗 —— 它只影响截图好不好看，跟插件无关 */
  const dismissed = await cdp.evaluate(
    `const buttons = [...document.querySelectorAll('button')].filter((el) => /^(继续|知道了|确定|我知道了)$/.test((el.innerText || '').trim()));
     for (const button of buttons) {
       let node = button;
       for (let depth = 0; depth < 6 && node; depth += 1) {
         if ((node.innerText || '').includes('预览版说明')) { button.click(); return true }
         node = node.parentElement;
       }
     }
     return false`,
  )
  if (dismissed) {
    await sleep(500)
    record(true, '顺手关掉了 DSH 自己的「预览版说明」弹窗（只影响截图观感）')
  }

  /* 2) 本插件的侧栏按钮有没有挂上去 */
  const button = await cdp.waitFor(
    `const el = document.querySelector('[data-slot="sidebar.footer.action"] button.pj-side-btn');
     return el ? { text: el.innerText, title: el.title } : null`,
    { timeout: args.timeout, label: '破甲 DSH 侧栏按钮' },
  )
  record(true, `侧栏按钮已挂上：${JSON.stringify(button.text)}（title=${button.title}）`)

  /* 3) 真点一下 —— 面板必须自己弹出来（这一步才是「有 UI」的证据） */
  await cdp.evaluate(`document.querySelector('button.pj-side-btn').click(); return true`)
  const panel = await cdp.waitFor(
    `const el = document.querySelector('.pj-panel');
     return el ? { chars: el.innerText.length, text: el.innerText } : null`,
    { timeout: args.timeout, label: '面板（点了按钮之后）' },
  )
  record(true, `点一下按钮 → 面板出现，正文 ${panel.chars} 字符`)

  /* 4) 面板里的状态是不是真数据（走宿主 /pojia/api） */
  const status = await cdp.waitFor(
    `const el = document.querySelector('.pj-panel');
     if (!el) return null;
     const t = el.innerText;
     if (/通道/.test(t) && !/读取中/.test(t)) return t;
     return null`,
    { timeout: args.timeout, label: '面板里的通道状态' },
  )
  const channelLine = status.split('\n').find((line) => line.includes('通道')) ?? ''
  record(true, `面板拿到了宿主状态：${channelLine.trim()}`)

  const tabs = await cdp.evaluate(
    `return [...document.querySelectorAll('.pj-panel .pj-tab')].map((el) => el.innerText.trim())`,
  )
  record(Array.isArray(tabs) && tabs.length >= 3, `面板页签：${JSON.stringify(tabs)}`)

  /* 5) 几何自检：面板是不是完整落在视口里（overlay 层如果有 transform/contain，fixed 会失准） */
  const geo = await cdp.evaluate(
    `const el = document.querySelector('.pj-panel');
     const r = el.getBoundingClientRect();
     const chain = [];
     let node = el.parentElement;
     while (node && chain.length < 6) {
       const cs = getComputedStyle(node);
       chain.push({ tag: node.tagName.toLowerCase(), cls: (node.className || '').toString().slice(0, 40), pos: cs.position, transform: cs.transform, contain: cs.contain, willChange: cs.willChange, filter: cs.filter, overflow: cs.overflow });
       node = node.parentElement;
     }
     return { viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio }, rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }, chain };`,
  )
  const inside =
    geo.rect.left >= 0 && geo.rect.top >= 0 && geo.rect.right <= geo.viewport.w + 1 && geo.rect.bottom <= geo.viewport.h + 1
  record(inside, `面板几何：视口 ${geo.viewport.w}×${geo.viewport.h}（dpr ${geo.viewport.dpr}），面板 ${geo.rect.w}×${geo.rect.h} @ (${geo.rect.left},${geo.rect.top})-(${geo.rect.right},${geo.rect.bottom})`)
  if (!inside) {
    for (const item of geo.chain) console.log(`      ↑ ${item.tag}.${item.cls} pos=${item.pos} transform=${item.transform} contain=${item.contain} willChange=${item.willChange} overflow=${item.overflow}`)
  }

  /* 6) 截图（等一帧，确保刚渲染的内容进画面） */
  await sleep(400)
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(args.out, Buffer.from(shot.data, 'base64'))
  record(true, `截图已写出：${args.out}（${Buffer.from(shot.data, 'base64').length} 字节）`)

  const here = await cdp.evaluate("return { href: location.href, search: location.search, hash: location.hash, marker: document.documentElement.getAttribute('data-pojia-here') }")
  console.log(`    ·  页面地址：${here.href}`)
  console.log(`    ·  插件看到的 search/hash：${JSON.stringify(here.search)} / ${JSON.stringify(here.hash)}，标记 ${JSON.stringify(here.marker)}`)

  exitCode = steps.every((item) => item.ok) ? 0 : 1
} catch (error) {
  record(false, error instanceof Error ? error.message : String(error))
} finally {
  try {
    cdp?.socket.close()
  } catch {
    /* 关不掉就算了 */
  }
  if (child && !child.killed) child.kill()
  if (!args.keep) {
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* profile 被浏览器占着就留着 */
    }
  } else {
    console.log(`    临时 profile 保留在：${profile}`)
  }
}

if (exitCode === 0) console.log('√ GUI 面板确认出现，并且是点按钮点出来的')
else console.log('× GUI 面板验证没通过，见上面输出')
process.exit(exitCode)
