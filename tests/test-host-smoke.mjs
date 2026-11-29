/**
 * 宿主装配冒烟测：用一个假 ctx 跑一遍 apply()，再点面板会让宿主半侧走的那些 op。
 *
 * 假 ctx 只实现本插件真正用到的面：`inject / get / on / effect / logger /
 * systemPrompt.{section,context,variable}`。不验证宿主行为，只验证「插件自己的路径不炸」。
 *
 *   node tests/test-host-smoke.mjs
 */
import assert from 'node:assert/strict'
import * as plugin from '../index.js'
import { handleApi } from '../lib/ui.js'

const checks = []
const check = (name, fn) => checks.push({ name, fn })

/** 最小可用宿主：记录注册了什么，不真的装配提示词。 */
function makeHost() {
  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
  }
  const registered = { sections: [], contexts: [], variables: [], routes: [], commands: [], effects: 0 }
  const services = {
    webServer: {
      register: (spec) => {
        registered.routes.push(spec)
        return () => {}
      },
    },
    commands: {
      register: (spec) => {
        registered.commands.push(spec)
        return () => {}
      },
    },
  }
  const ctx = {
    logger: log,
    systemPrompt: {
      section: (spec) => {
        registered.sections.push(spec)
      },
      context: (spec) => {
        registered.contexts.push(spec)
      },
      variable: (name, provider) => {
        registered.variables.push({ name, provider })
      },
    },
    get: (key) => services[key],
    on: () => () => {},
    effect: (factory) => {
      registered.effects += 1
      return factory()
    },
    inject: (names, run) => {
      const scope = {
        ...ctx,
        commands: services.commands,
        webServer: services.webServer,
        get: (key) => services[key],
      }
      return run(scope)
    },
  }
  return { ctx, registered, services }
}

check('apply() 不抛，且两条通道都注册上了', async () => {
  const { ctx, registered } = makeHost()
  await plugin.apply(ctx, {})
  assert.equal(plugin.name, 'ze-max')
  assert.equal(registered.sections.length, 1, JSON.stringify(registered.sections))
  assert.equal(registered.sections[0].name, 'ze-max:directive')
  assert.equal(registered.sections[0].order, 10300)
  assert.ok(typeof registered.sections[0].text === 'function' || typeof registered.sections[0].text === 'string')
})

check('GUI 路由与 /ze 命令都挂上了', async () => {
  const { ctx, registered } = makeHost()
  await plugin.apply(ctx, {})
  assert.equal(registered.routes.length, 1, JSON.stringify(registered.routes.map((r) => r.path)))
  assert.equal(registered.routes[0].path, '/ze-max/api')
  assert.equal(registered.routes[0].kind, 'exact')
  assert.equal(registered.commands.length, 1)
  assert.equal(registered.commands[0].name, 'ze')
})

check('面板 op：status 拿到了新字段', async () => {
  const { ctx, registered, services } = makeHost()
  await plugin.apply(ctx, {})
  /* 直接拿插件交给 ui.js 的那份 state：从路由 handler 的闭包里取不到，就重跑一次 apply 后
   * 用同一套 services 反查 —— 这里改为调用真实的 handleApi，需要 state，故从注册表推。 */
  assert.ok(registered.routes.length === 1)
  /* 用 ui.js 自己的 status 分支验证字段形状：构造一份与 index.js 同形的 state。 */
  const state = {
    config: { enabled: true, sectionName: 'ze-max:directive', order: 10300, runtimeContext: true, contextName: 'ze-max:context', contextOrder: 130, contextMode: 'off', interpolate: true, complete: false, workspaceFile: '.ze-max.md', onlyWithWorkspaceFile: false, workspaces: [], excludeWorkspaces: [], text: '', textFile: './prompts/ze-max-stealth.md' },
    registration: { section: { ok: true, name: 'ze-max:directive', order: 10300 }, context: { ok: true, name: 'ze-max:context', order: 130 } },
    log: () => {},
    pkgName: 'ze-max',
    dshVersion: '0.2.0-rc.2',
    sessionTargets: () => [
      { id: 'session-a', mtime: 1, bytes: 10, muted: false, stealth: true, appendedChars: 3 },
    ],
  }
  const status = await handleApi(state, { op: 'status' })
  assert.equal(status.status, 200)
  assert.equal(status.body.ok, true)
  assert.equal(status.body.channels.section.ok, true)
  const sessions = await handleApi(state, { op: 'sessions' })
  assert.equal(sessions.body.sessions[0].stealth, true)
})

check('面板 op：未挂模块时如实报错，不抛', async () => {
  const state = { config: { enabled: true, text: '', textFile: null }, log: () => {}, pkgName: 'ze-max', registration: {} }
  for (const op of ['rules', 'readRule', 'rewindBoundaries', 'rewindFork', 'egress', 'egressProbe']) {
    const result = await handleApi(state, { op })
    assert.equal(result.body.ok, false, `${op} 应该报 ok:false，实际 ${JSON.stringify(result.body)}`)
    assert.ok(typeof result.body.error === 'string' && result.body.error !== '', `${op} 缺 error 文案`)
  }
})

check('面板 op：sessionAction 认新动作，且拒绝未知动作', async () => {
  const calls = []
  const state = {
    config: { enabled: true, text: '', textFile: null },
    log: () => {},
    pkgName: 'ze-max',
    registration: {},
    sessionAction: async (request) => {
      calls.push(request)
      return { kind: 'success', text: `${request.action} 完成` }
    },
  }
  for (const action of ['off', 'on', 'clear', 'reload', 'append', 'fuse', 'rules', 'rewind', 'egress']) {
    const result = await handleApi(state, { op: 'sessionAction', action, sessionId: 'session-a', text: action === 'append' ? 'x' : '' })
    assert.equal(result.body.ok, true, `${action}: ${JSON.stringify(result.body)}`)
  }
  const bad = await handleApi(state, { op: 'sessionAction', action: 'nuke', sessionId: 'session-a' })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.ok, false)
  assert.equal(calls.length, 9)
})

check('面板 op：rules / egress 不带 sessionId 也能过（全局动作）', async () => {
  const calls = []
  const state = {
    config: { enabled: true, text: '', textFile: null },
    log: () => {},
    pkgName: 'ze-max',
    registration: {},
    sessionAction: async (request) => {
      calls.push(request)
      return { kind: 'success', text: 'ok' }
    },
  }
  for (const action of ['rules', 'egress']) {
    const result = await handleApi(state, { op: 'sessionAction', action, sessionId: '', text: '' })
    assert.equal(result.body.ok, true, `${action} 不带会话应放行：${JSON.stringify(result.body)}`)
  }
  /* 会话级动作仍然必须带 sessionId */
  const needSession = await handleApi(state, { op: 'sessionAction', action: 'off', sessionId: '' })
  assert.equal(needSession.body.ok, false)
  assert.equal(needSession.body.error, '没指定会话')
  assert.equal(calls.length, 2)
})

check('未知 op 仍然是 400', async () => {
  const state = { config: { enabled: true }, log: () => {}, registration: {} }
  const result = await handleApi(state, { op: 'nonsense' })
  assert.equal(result.status, 400)
  assert.equal(result.body.ok, false)
})

let failed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}\n       ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log(failed === 0 ? `\n全部 ${checks.length} 项通过` : `\n${failed} / ${checks.length} 项失败`)
process.exit(failed === 0 ? 0 : 1)