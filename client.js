/**
 * Ze Max —— 客户端（Web / Electron / Mobile）
 *
 * 侧栏一个 18px 盾牌图标（`sidebar.panellist`），点开是一整页面板（`main` 座席）。
 * 面板五页：状态 / 会话 / 规则集 / 撤销 / 出口，全部数据来自宿主半侧的
 * `POST /ze-max/api`（`lib/ui.js`）—— 客户端不自己读盘、不自己算，宿主说什么就显示什么。
 *
 * 三条硬约束：
 *   1. 不能用顶层 ESM（`export` / `import`）—— 整段会被 `Unexpected token` 判死，
 *      条目永远不激活。只能用 `window.__ModuleLoader__.load({id, factory})` 的工厂形式。
 *   2. 宿主刚起时 HTTP 路由可能还没注册：`bridge()` 失败一次会在 800ms 后重试一次。
 *   3. 浮层必须 portal 到 `document.body` —— 宿主的 dock/header 容器会裁 overflow。
 */

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
    id: 'ze-max',
    factory: (require) => {
      let React
      try {
        React = require('react')
      } catch (e) { console.debug('[Ze Max] require react 失败：', e?.message ?? e) }
      if (!React && typeof window !== 'undefined') React = window.React
      let ReactDOM = null
      try {
        ReactDOM = require('react-dom')
      } catch (e) { console.debug('[Ze Max] require react-dom 失败：', e?.message ?? e) }
      if (!ReactDOM && typeof window !== 'undefined') ReactDOM = window.ReactDOM

      const h = React && React.createElement
      const createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null

      const API = '/ze-max/api'
      const PANEL_ID = 'ze-max'

      /* ───────────────────────── 宿主桥接 ───────────────────────── */

      const urlOf = (path) => {
        try {
          return new URL(path, document.baseURI).toString()
        } catch {
          return path
        }
      }

      /** POST 一个 op。失败一次隔 800ms 再试一次（宿主刚起时路由尚未注册）。 */
      async function bridge(payload, { retry = true, timeoutMs = 30000 } = {}) {
        const attempt = async () => {
          const response = await fetch(urlOf(API), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload ?? {}),
            signal: AbortSignal.timeout(timeoutMs),
          })
          const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
          if (!response.ok && data?.ok !== false) return { ok: false, error: `HTTP ${response.status}` }
          return data ?? { ok: false, error: '空响应' }
        }
        try {
          return await attempt()
        } catch (error) {
          if (!retry) return { ok: false, error: error instanceof Error ? error.message : String(error) }
          await new Promise((resolve) => setTimeout(resolve, 800))
          try {
            return await attempt()
          } catch (again) {
            return { ok: false, error: again instanceof Error ? again.message : String(again) }
          }
        }
      }

      /* ───────────────────────── Store ───────────────────────── */

      function createStore() {
        let state = {
          ready: false,
          loading: false,
          error: null,
          tab: 'status',
          status: null,
          sessions: [],
          rules: null,
          ruleText: null,
          text: null,
          draft: null,
          rewind: null,
          egress: null,
          toast: '',
          toastVisible: false,
          busy: '',
        }
        const listeners = new Set()
        let toastTimer = null

        const get = () => state
        const setState = (patch) => {
          state = Object.assign({}, state, patch)
          for (const listener of listeners) listener()
        }
        const useStore = () => {
          const [, force] = React.useState(0)
          React.useEffect(() => {
            const listener = () => force((v) => v + 1)
            listeners.add(listener)
            return () => listeners.delete(listener)
          }, [])
          return state
        }
        const showToast = (msg) => {
          if (toastTimer) clearTimeout(toastTimer)
          setState({ toast: msg, toastVisible: true })
          toastTimer = setTimeout(() => setState({ toastVisible: false }), 2400)
        }

        const refresh = async () => {
          setState({ loading: true, error: null })
          const [status, sessions] = await Promise.all([bridge({ op: 'status' }), bridge({ op: 'sessions' })])
          const patch = { loading: false, ready: true }
          if (status?.ok === true) {
            patch.status = status
          } else {
            patch.error = status?.error ?? '读不到状态'
          }
          if (sessions?.ok === true) patch.sessions = sessions.sessions ?? []
          setState(patch)
          return status
        }

        const loadRules = async () => {
          setState({ busy: 'rules' })
          const result = await bridge({ op: 'rules' })
          setState({ busy: '', rules: result?.ok === true ? result : { ok: false, error: result?.error ?? '读不到规则集' } })
          return result
        }

        const previewRule = async (file) => {
          setState({ busy: 'ruleText' })
          const result = await bridge({ op: 'readRule', file })
          setState({ busy: '', ruleText: result?.ok === true ? result : { ok: false, error: result?.error ?? '读不到正文', file } })
          return result
        }

        const loadRewind = async (sessionId) => {
          if (!sessionId) {
            setState({ rewind: { ok: false, error: '先选一个会话' } })
            return null
          }
          setState({ busy: 'rewind' })
          const result = await bridge({ op: 'rewindBoundaries', sessionId })
          setState({ busy: '', rewind: result ?? { ok: false, error: '读不到回合边界' } })
          return result
        }

        const forkRewind = async (sessionId, atSeq) => {
          setState({ busy: 'fork' })
          const result = await bridge({ op: 'rewindFork', sessionId, atSeq })
          setState({ busy: '' })
          showToast(result?.ok === true ? `已撤销 → 新会话 ${result.sessionId ?? ''}` : `撤销失败：${result?.error ?? '未知'}`)
          return result
        }

        const probeEgress = async (force = true) => {
          setState({ busy: 'egress' })
          const result = await bridge({ op: 'egressProbe', force }, { timeoutMs: 40000 })
          setState({ busy: '', egress: result ?? { ok: false, error: '出口校验没有返回' } })
          return result
        }

        const loadEgress = async () => {
          const result = await bridge({ op: 'egress' })
          setState({ egress: { ...(result ?? {}), cachedOnly: true } })
          return result
        }

        const act = async (action, sessionId, text = '') => {
          setState({ busy: action })
          const result = await bridge({ op: 'sessionAction', action, sessionId, text })
          setState({ busy: '' })
          showToast(result?.ok === true ? (result.text ?? '完成').split('\n')[0] : `被拒：${result?.error ?? '未知'}`)
          return result
        }

        /* ── 正文读写：备份/还原那套在宿主半侧（lib/ui.js 的 saveText/restoreText）── */

        const loadText = async () => {
          setState({ busy: 'text' })
          const result = await bridge({ op: 'text' })
          setState({ busy: '', text: result?.ok === true ? result : { ok: false, error: result?.error ?? '读不到正文' } })
          return result
        }

        const saveTextContent = async (body) => {
          setState({ busy: 'saveText' })
          const result = await bridge({ op: 'saveText', text: body }, { timeoutMs: 40000 })
          setState({ busy: '' })
          showToast(result?.ok === true ? `已保存（${num(result.bytes)} 字节 · 备份 ${result.backup ?? '无'}）` : `保存失败：${result?.error ?? '未知'}`)
          if (result?.ok === true) {
            await loadText()
            await refresh()
          }
          return result
        }

        const restoreBackup = async (before = null) => {
          setState({ busy: 'restoreText' })
          const result = await bridge({ op: 'restoreText', before }, { timeoutMs: 40000 })
          setState({ busy: '' })
          showToast(result?.ok === true ? `已还原（来自 ${result.from ?? '最新备份'}）` : `还原失败：${result?.error ?? '未知'}`)
          if (result?.ok === true) {
            await loadText()
            await refresh()
          }
          return result
        }

        const dispose = () => {
          if (toastTimer) clearTimeout(toastTimer)
          toastTimer = null
          listeners.clear()
        }

        return {
          get,
          setState,
          useStore,
          showToast,
          refresh,
          loadRules,
          previewRule,
          loadRewind,
          forkRewind,
          probeEgress,
          loadEgress,
          loadText,
          saveTextContent,
          restoreBackup,
          act,
          dispose,
        }
      }

      /* ───────────────────────── 小零件 ───────────────────────── */

      const ZeMaxIcon = () =>
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            width: 18,
            height: 18,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.85,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
            className: 'ze-max-icon',
          },
          h('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }),
          h('path', { d: 'M13 8l-3 4h4l-2 4', strokeWidth: 1.9, opacity: 0.75 }),
        )

      const Badge = ({ ok, children }) =>
        h('span', { className: `ze-max-badge ${ok ? 'is-ok' : 'is-warn'}` }, children)

      const Row = ({ label, children }) =>
        h('div', { className: 'ze-max-row' }, h('span', { className: 'ze-max-row-label' }, label), h('span', { className: 'ze-max-row-value' }, children))

      const Btn = ({ onClick, children, disabled, primary }) =>
        h(
          'button',
          {
            type: 'button',
            className: `ze-max-btn${primary ? ' is-primary' : ''}`,
            onClick,
            disabled: disabled === true,
          },
          children,
        )

      const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—')

      /* ───────────────────────── 面板：状态页 ───────────────────────── */

      function StatusTab({ store }) {
        const state = store.useStore()
        const status = state.status
        if (status === null) {
          return h('div', { className: 'ze-max-empty' }, state.loading ? '读取中…' : '还没有数据。点「刷新」。')
        }
        const config = status.config ?? {}
        const text = status.text ?? {}
        const channels = status.channels ?? {}
        const install = status.install ?? {}
        const dsh = status.dsh ?? {}
        return h(
          'div',
          { className: 'ze-max-stack' },
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '注入通道'),
            h(Row, { label: '插件版本' }, `v${status.version ?? '—'} · DSH ${dsh.version ?? '未知'}`),
            h(
              Row,
              { label: '提示词段' },
              channels.section?.ok ? h(Badge, { ok: true }, '已挂') : h(Badge, { ok: false }, '未挂'),
              ` ${channels.section?.name ?? config.sectionName ?? ''} @${config.order ?? ''}`,
            ),
            h(
              Row,
              { label: '运行时上下文' },
              channels.context?.ok ? h(Badge, { ok: true }, '已挂') : h(Badge, { ok: false }, '未挂'),
              ` ${config.contextName ?? ''} @${config.contextOrder ?? ''} · mode=${config.contextMode ?? 'brief'}`,
            ),
            channels.context?.error ? h(Row, { label: '上下文关闭原因' }, channels.context.error) : null,
            h(Row, { label: '工作区覆盖' }, config.workspaceFile === false ? '已关闭' : (config.workspaceFile ?? '')),
          ),
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '当前正文'),
            h(Row, { label: '来源' }, text.source ?? '—'),
            h(Row, { label: '长度' }, `${num(text.chars)} 字符 · ${num(text.bytes)} 字节`),
            h(Row, { label: '文件' }, text.file ?? '（行内正文）'),
            h(Row, { label: '可编辑' }, text.editable ? h(Badge, { ok: true }, '是') : h(Badge, { ok: false }, '否')),
            h(Row, { label: '备份' }, `${num(text.backups)} 份`),
            text.error ? h(Row, { label: '读取异常' }, text.error) : null,
          ),
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '第六条通道 · 熔断抢救'),
            h(Row, { label: '模块' }, status.fuseGuard?.attached ? h(Badge, { ok: true }, '已挂') : h(Badge, { ok: false }, status.fuseGuard?.note ?? '未挂')),
            status.fuseGuard?.attached
              ? h(
                  React.Fragment,
                  null,
                  h(Row, { label: '次数上限' }, `${status.fuseGuard.maxRescues} · 续写上限 ${status.fuseGuard.maxResumes}`),
                  h(Row, { label: '兜底链' }, (status.fuseGuard.chain ?? []).map((item) => `${item.provider}/${item.model}`).join(' → ') || '（空）'),
                  h(Row, { label: '已捕获' }, `${status.fuseGuard.fuseHits ?? 0} 次熔断 · 换路 ${status.fuseGuard.modelSelects ?? 0} 次`),
                )
              : null,
            h(Row, { label: '拒答重试' }, status.refusalRetry?.attached ? h(Badge, { ok: true }, '已挂') : h(Badge, { ok: false }, status.refusalRetry?.note ?? '未挂')),
          ),
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '安装'),
            h(Row, { label: '目录' }, status.packageDir ?? '—'),
            h(Row, { label: 'profile' }, `${install.profile ?? '—'} · 链接 ${install.link ?? '—'}`),
            h(Row, { label: '依赖声明' }, install.dependency ?? '—'),
            h(Row, { label: 'bundles' }, install.bundlesHasSelf ? h(Badge, { ok: true }, '已登记') : h(Badge, { ok: false }, '未登记')),
          ),
        )
      }

      /* ───────────────────────── 面板：会话页 ───────────────────────── */

      function SessionsTab({ store }) {
        const state = store.useStore()
        const [selected, setSelected] = React.useState(null)
        const sessions = state.sessions ?? []
        const current = selected ?? sessions[0]?.id ?? null
        const busy = state.busy !== ''

        return h(
          'div',
          { className: 'ze-max-stack' },
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, `会话（最近 ${sessions.length} 个）`),
            sessions.length === 0
              ? h('div', { className: 'ze-max-empty' }, '没有读到会话目录。')
              : h(
                  'div',
                  { className: 'ze-max-list' },
                  sessions.map((item) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        key: item.id,
                        className: `ze-max-item${current === item.id ? ' is-active' : ''}`,
                        onClick: () => setSelected(item.id),
                      },
                      h('span', { className: 'ze-max-item-id' }, item.id),
                      h(
                        'span',
                        { className: 'ze-max-item-tags' },
                        item.muted ? h(Badge, { ok: false }, '静音') : null,
                        item.stealth ? h(Badge, { ok: false }, '低密度') : null,
                        item.appendedChars > 0 ? h(Badge, { ok: true }, `追加 ${item.appendedChars}`) : null,
                      ),
                    ),
                  ),
                ),
          ),
          current === null
            ? null
            : h(
                'div',
                { className: 'ze-max-card' },
                h('h3', { className: 'ze-max-card-title' }, '动作'),
                h('div', { className: 'ze-max-actions' },
                  h(Btn, { disabled: busy, onClick: () => store.act('off', current) }, '静音本会话'),
                  h(Btn, { disabled: busy, onClick: () => store.act('on', current) }, '恢复注入'),
                  h(Btn, { disabled: busy, onClick: () => store.act('fuse', current, '低密度') }, '切低密度措辞'),
                  h(Btn, { disabled: busy, onClick: () => store.act('fuse', current, '恢复') }, '切回标准版'),
                  h(Btn, { disabled: busy, onClick: () => store.act('clear', current) }, '清空追加'),
                  h(Btn, { disabled: busy, onClick: () => store.act('reload', current) }, '重载正文'),
                ),
                h('div', { className: 'ze-max-note' }, '动作与 /ze 斜杠命令走同一套实现，回执完全一致。'),
              ),
        )
      }

      /* ───────────────────────── 面板：规则集页 ───────────────────────── */

      function RulesTab({ store }) {
        const state = store.useStore()
        const rules = state.rules
        const preview = state.ruleText
        return h(
          'div',
          { className: 'ze-max-stack' },
          h(
            'div',
            { className: 'ze-max-card' },
            h(
              'div',
              { className: 'ze-max-card-head' },
              h('h3', { className: 'ze-max-card-title' }, '注入正文候选'),
              h(Btn, { onClick: () => store.loadRules(), disabled: state.busy === 'rules' }, state.busy === 'rules' ? '读取中…' : '刷新'),
            ),
            rules === null
              ? h('div', { className: 'ze-max-empty' }, '点「刷新」列出 prompts/ 下的正文。')
              : rules.ok !== true
                ? h('div', { className: 'ze-max-error' }, rules.error ?? '读不到')
                : h(
                    React.Fragment,
                    null,
                    h(Row, { label: '当前生效' }, rules.activeFile === null ? '行内正文（config.text）' : rules.activeFile),
                    rules.overrideFile ? h(Row, { label: '运行期覆盖' }, rules.overrideFile) : null,
                    h(
                      'div',
                      { className: 'ze-max-list' },
                      (rules.files ?? []).map((item) =>
                        h(
                          'div',
                          { key: item.name, className: `ze-max-item${item.active ? ' is-active' : ''}` },
                          h('span', { className: 'ze-max-item-id' }, `${item.active ? '▶ ' : ''}${item.name}`),
                          h('span', { className: 'ze-max-item-tags' }, `${(item.bytes / 1024).toFixed(1)} KB`),
                          h(Btn, { onClick: () => store.previewRule(item.file) }, '预览'),
                          h(Btn, { onClick: () => store.act('rules', '', item.name) }, '切到这份'),
                        ),
                      ),
                    ),
                    h('div', { className: 'ze-max-actions' }, h(Btn, { onClick: () => store.act('rules', '', '重置') }, '撤掉运行期覆盖')),
                    h('div', { className: 'ze-max-note' }, '运行期切换只改内存，不写盘；重启 DSH 后回到 cordis.patch.yml 里 textFile 指的那份。'),
                  ),
          ),
          preview === null
            ? null
            : h(
                'div',
                { className: 'ze-max-card' },
                h('h3', { className: 'ze-max-card-title' }, `预览：${preview.file ?? ''}`),
                preview.ok !== true
                  ? h('div', { className: 'ze-max-error' }, preview.error ?? '读不到')
                  : h('pre', { className: 'ze-max-pre' }, preview.text),
              ),
        )
      }

      /* ───────────────────────── 面板：撤销页 ───────────────────────── */

      function RewindTab({ store }) {
        const state = store.useStore()
        const rewind = state.rewind
        const sessions = state.sessions ?? []
        const [selected, setSelected] = React.useState(null)
        const current = selected ?? sessions[0]?.id ?? ''
        const boundaries = rewind?.boundaries ?? []
        return h(
          'div',
          { className: 'ze-max-stack' },
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '撤销（走宿主 sessionController.fork）'),
            h(
              'div',
              { className: 'ze-max-actions' },
              h(
                'select',
                {
                  className: 'ze-max-select',
                  value: current,
                  onChange: (event) => setSelected(event.target.value),
                },
                sessions.map((item) => h('option', { key: item.id, value: item.id }, item.id)),
              ),
              h(Btn, { onClick: () => store.loadRewind(current), disabled: state.busy === 'rewind' }, state.busy === 'rewind' ? '读取中…' : '列回合边界'),
            ),
            rewind === null
              ? h('div', { className: 'ze-max-empty' }, '选一个会话，再点「列回合边界」。')
              : rewind.ok !== true
                ? h('div', { className: 'ze-max-error' }, rewind.error ?? '读不到回合边界')
                : h(
                    React.Fragment,
                    null,
                    h(Row, { label: '已完成回合' }, `${boundaries.length} 个${rewind.partial ? '（只看了日志尾部）' : ''}`),
                    h(Row, { label: '模块状态' }, rewind.status ?? '—'),
                    h(
                      'div',
                      { className: 'ze-max-list' },
                      boundaries
                        .slice()
                        .reverse()
                        .map((item) =>
                          h(
                            'div',
                            { key: item.seq, className: 'ze-max-item' },
                            h('span', { className: 'ze-max-item-id' }, `#${item.turn ?? '?'} · seq ${item.seq}`),
                            h(Btn, { onClick: () => store.forkRewind(current, item.seq), disabled: state.busy === 'fork' }, '退回这里'),
                          ),
                        ),
                    ),
                  ),
            h('div', { className: 'ze-max-note' }, '撤销 = 把该边界之后的事件 fork 成一个新会话；原会话不动。'),
          ),
        )
      }

      /* ───────────────────────── 面板：出口页 ───────────────────────── */

      function EgressTab({ store }) {
        const state = store.useStore()
        const egress = state.egress
        return h(
          'div',
          { className: 'ze-max-stack' },
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '出口闸门（ze_net.py check）'),
            h(
              'div',
              { className: 'ze-max-actions' },
              h(Btn, { primary: true, onClick: () => store.probeEgress(true), disabled: state.busy === 'egress' }, state.busy === 'egress' ? '检测中（约 7 秒）…' : '跑一次校验'),
              h(Btn, { onClick: () => store.loadEgress() }, '看上次结果'),
            ),
            egress === null
              ? h('div', { className: 'ze-max-empty' }, '还没检测。点「跑一次校验」——会实际联网探针，约 7 秒。')
              : h(
                  React.Fragment,
                  null,
                  h(Row, { label: '结论' }, egress.ok === true ? h(Badge, { ok: true }, 'PASS') : h(Badge, { ok: false }, egress.reason ?? egress.verdict ?? 'FAIL')),
                  egress.status ? h(Row, { label: '缓存' }, egress.status) : null,
                  h(Row, { label: '脚本' }, egress.script ?? '—'),
                  egress.exitCode !== null && egress.exitCode !== undefined ? h(Row, { label: '退出码' }, String(egress.exitCode)) : null,
                  egress.lines?.length ? h('pre', { className: 'ze-max-pre' }, egress.lines.slice(0, 30).join('\n')) : null,
                ),
            h('div', { className: 'ze-max-note' }, '这里只做观测；真正的拦截在 ze_net.py gate 那侧。'),
          ),
        )
      }

      /* ───────────────────────── 面板：正文页（读写 + 备份/还原）───────────────────────── */

      function TextTab({ store }) {
        const state = store.useStore()
        const info = state.text
        const [draft, setDraft] = React.useState(null)

        React.useEffect(() => {
          if (info === null) store.loadText()
        }, [info])

        if (info === null) return h('div', { className: 'ze-max-empty' }, '读取中…')
        if (info.ok !== true) return h('div', { className: 'ze-max-error' }, info.error ?? '读不到正文')

        const body = draft === null ? (info.text ?? '') : draft
        const dirty = draft !== null && draft !== info.text
        const backups = Array.isArray(info.backups) ? info.backups : []

        return h(
          'div',
          { className: 'ze-max-stack' },
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '当前注入正文'),
            h(Row, { label: '来源' }, info.source ?? '—'),
            h(Row, { label: '文件' }, info.file ?? '（行内正文，不可编辑）'),
            h(Row, { label: '长度' }, `${num(info.chars)} 字符`),
            h(Row, { label: '可编辑' }, info.editable ? h(Badge, { ok: true }, '是') : h(Badge, { ok: false }, '否（不在包内）')),
            h(Row, { label: '备份' }, `${backups.length} 份`),
            h('div', { className: 'ze-max-note' }, '面板每轮现读正文，保存后下一个回合就生效，不用重启 DSH。'),
          ),
          info.editable
            ? h(
                'div',
                { className: 'ze-max-card' },
                h(
                  'div',
                  { className: 'ze-max-card-head' },
                  h('h3', { className: 'ze-max-card-title' }, dirty ? '编辑（有未保存改动）' : '编辑'),
                  h(
                    'div',
                    { className: 'ze-max-actions', style: { marginTop: 0 } },
                    h(Btn, { onClick: () => store.loadText() }, '重新读盘'),
                    h(Btn, { onClick: () => setDraft(null), disabled: draft === null }, '丢弃改动'),
                    h(
                      Btn,
                      { primary: true, disabled: !dirty || state.busy === 'saveText', onClick: () => store.saveTextContent(body) },
                      '保存（先自动备份）',
                    ),
                  ),
                ),
                h('textarea', {
                  className: 'ze-max-editor',
                  value: body,
                  spellCheck: false,
                  onChange: (event) => setDraft(event.target.value),
                }),
              )
            : null,
          h(
            'div',
            { className: 'ze-max-card' },
            h('h3', { className: 'ze-max-card-title' }, '备份与还原'),
            backups.length === 0
              ? h('div', { className: 'ze-max-empty' }, '还没有备份。第一次保存时会自动存一份。')
              : h(
                  'div',
                  { className: 'ze-max-list' },
                  backups.slice(0, 12).map((item) =>
                    h(
                      'div',
                      { key: item.name, className: 'ze-max-item' },
                      h('span', { className: 'ze-max-item-id' }, item.name),
                      h('span', { className: 'ze-max-item-tags' }, `${num(item.bytes)} B`),
                      h(Btn, { disabled: state.busy === 'restoreText', onClick: () => store.restoreBackup(item.name) }, '还原这份'),
                    ),
                  ),
                ),
            backups.length > 0
              ? h(
                  'div',
                  { className: 'ze-max-actions' },
                  h(Btn, { disabled: state.busy === 'restoreText', onClick: () => store.restoreBackup(null) }, '还原最新一份'),
                )
              : null,
            h('div', { className: 'ze-max-note' }, '还原前会先把当前内容另存一份（-还原前 后缀），不会丢现状。'),
          ),
        )
      }

      /* ───────────────────────── 面板主体 ───────────────────────── */

      const TABS = [
        { id: 'status', label: '状态' },
        { id: 'sessions', label: '会话' },
        { id: 'text', label: '正文' },
        { id: 'rules', label: '规则集' },
        { id: 'rewind', label: '撤销' },
        { id: 'egress', label: '出口' },
      ]

      function makePanel(store) {
        return function ZeMaxPanel() {
          const state = store.useStore()

          React.useEffect(() => {
            if (!state.ready && !state.loading) store.refresh()
          }, [state.ready, state.loading])

          const body =
            state.tab === 'sessions'
              ? h(SessionsTab, { store })
              : state.tab === 'text'
                ? h(TextTab, { store })
                : state.tab === 'rules'
                  ? h(RulesTab, { store })
                  : state.tab === 'rewind'
                    ? h(RewindTab, { store })
                    : state.tab === 'egress'
                      ? h(EgressTab, { store })
                      : h(StatusTab, { store })

          return h(
            'div',
            { className: 'ze-max-panel' },
            h(
              'header',
              { className: 'ze-max-panel-head' },
              h('div', { className: 'ze-max-panel-title' }, h(ZeMaxIcon), h('span', null, 'Ze Max'), h('span', { className: 'ze-max-ver' }, `v${state.status?.version ?? '1.1.0'}`)),
              h(
                'div',
                { className: 'ze-max-panel-tools' },
                h(Btn, { onClick: () => store.refresh(), disabled: state.loading }, state.loading ? '刷新中…' : '刷新'),
              ),
            ),
            state.error ? h('div', { className: 'ze-max-error' }, state.error) : null,
            h(
              'nav',
              { className: 'ze-max-tabs' },
              TABS.map((tab) =>
                h(
                  'button',
                  {
                    type: 'button',
                    key: tab.id,
                    className: `ze-max-tab${state.tab === tab.id ? ' is-active' : ''}`,
                    onClick: () => {
                      store.setState({ tab: tab.id })
                      if (tab.id === 'rules' && store.get().rules === null) store.loadRules()
                      if (tab.id === 'egress' && store.get().egress === null) store.loadEgress()
                    },
                  },
                  tab.label,
                ),
              ),
            ),
            h('div', { className: 'ze-max-panel-body' }, body),
          )
        }
      }

      /* ───────────────────────── 侧栏图标 ───────────────────────── */

      function makePanelIcon(store) {
        return function ZeMaxPanelIcon() {
          const state = store.useStore()
          const open = () => {
            /* `layout.selectPanel` 由宿主 shell 提供；拿不到就退回提示，绝不静默。 */
            let layout = store.layout
            if (!layout && store.resolveLayout) layout = store.resolveLayout()
            if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(PANEL_ID)
            else store.showToast('面板座席不可用（宿主没有 layout.selectPanel）')
          }
          return h(
            'button',
            {
              type: 'button',
              title: `Ze Max ${state.status?.version ?? ''} · 点开面板`,
              'aria-label': 'Ze Max',
              onClick: open,
              className: 'ze-max-trigger',
            },
            h(ZeMaxIcon),
          )
        }
      }

      /* ───────────────────────── 微胶囊 Toast ───────────────────────── */

      function makeMicroToast(store) {
        return function MicroToast() {
          const state = store.useStore()
          if (!state.toastVisible || !state.toast) return null
          const node = h(
            'div',
            { className: 'ze-max-toast', role: 'status', 'aria-live': 'polite' },
            h('span', { className: 'ze-max-toast-dot' }, '●'),
            h('span', null, state.toast),
          )
          return createPortal === null ? node : createPortal(node, document.body)
        }
      }

      /* ───────────────────────── 样式 ───────────────────────── */

      const CSS = `
.ze-max-trigger{display:flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;border:0;border-radius:10px;background:transparent;color:inherit;cursor:pointer;box-sizing:border-box;transition:background-color .15s ease}
.ze-max-trigger:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}
.ze-max-trigger:focus-visible{outline:2px solid var(--dsw-alias-border-accent,#10b981);outline-offset:1px}
.ze-max-icon{display:block;flex:none;color:var(--dsw-alias-text-accent,#10b981)}
.ze-max-panel{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-text-primary,inherit);font-size:13px;line-height:1.55}
.ze-max-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px 10px}
.ze-max-panel-title{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600}
.ze-max-ver{font-size:11px;font-weight:500;opacity:.6}
.ze-max-panel-tools{display:flex;gap:8px}
.ze-max-tabs{display:flex;gap:4px;padding:0 12px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.08));overflow-x:auto}
.ze-max-tab{padding:7px 12px;border:0;background:transparent;color:inherit;font-size:12.5px;font-weight:500;opacity:.62;cursor:pointer;border-bottom:2px solid transparent;white-space:nowrap}
.ze-max-tab.is-active{opacity:1;border-bottom-color:var(--dsw-alias-border-accent,#10b981)}
.ze-max-panel-body{flex:1;min-height:0;overflow-y:auto;padding:14px 16px 24px}
.ze-max-stack{display:flex;flex-direction:column;gap:12px}
.ze-max-card{border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.08));border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1,transparent)}
.ze-max-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.ze-max-card-title{margin:0 0 8px;font-size:12.5px;font-weight:600;letter-spacing:.2px;opacity:.85}
.ze-max-card-head .ze-max-card-title{margin:0}
.ze-max-row{display:flex;gap:10px;padding:3px 0;align-items:baseline}
.ze-max-row-label{flex:none;width:110px;font-size:11.5px;opacity:.6}
.ze-max-row-value{flex:1;min-width:0;word-break:break-word;font-variant-numeric:tabular-nums}
.ze-max-badge{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;margin-right:6px}
.ze-max-badge.is-ok{background:rgba(16,185,129,.16);color:#0f9d6f}
.ze-max-badge.is-warn{background:rgba(239,68,68,.14);color:#dc2626}
.ze-max-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
.ze-max-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));text-align:left;color:inherit;font:inherit}
.ze-max-item.is-active{border-color:var(--dsw-alias-border-accent,#10b981)}
button.ze-max-item{cursor:pointer}
.ze-max-item-id{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.ze-max-item-tags{display:flex;align-items:center;gap:2px;font-size:11px;opacity:.8;flex:none}
.ze-max-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.ze-max-btn{padding:5px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.12));background:transparent;color:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .15s ease}
.ze-max-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}
.ze-max-btn:disabled{opacity:.45;cursor:default}
.ze-max-btn.is-primary{border-color:var(--dsw-alias-border-accent,#10b981);color:#0f9d6f}
.ze-max-select{padding:5px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.12));background:transparent;color:inherit;font-size:12px;max-width:100%}
.ze-max-editor{display:block;width:100%;min-height:260px;margin-top:10px;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.02));color:inherit;font-size:11.5px;line-height:1.6;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical;box-sizing:border-box}
.ze-max-editor:focus-visible{outline:2px solid var(--dsw-alias-border-accent,#10b981);outline-offset:1px}
.ze-max-note{margin-top:10px;font-size:11px;opacity:.55;line-height:1.5}
.ze-max-empty{padding:18px 0;font-size:12px;opacity:.55}
.ze-max-error{margin:0 0 10px;padding:8px 10px;border-radius:8px;background:rgba(239,68,68,.1);color:#dc2626;font-size:12px}
.ze-max-pre{margin:8px 0 0;padding:10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));font-size:11px;line-height:1.5;max-height:320px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.ze-max-toast{position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:9999;display:flex;align-items:center;gap:8px;max-width:min(520px,calc(100vw - 32px));padding:7px 18px;border-radius:20px;background:rgba(17,24,39,0.92);backdrop-filter:blur(12px);color:#f9fafb;font-size:12px;font-weight:500;letter-spacing:.3px;border:1px solid rgba(16,185,129,0.35);box-shadow:0 8px 24px rgba(0,0,0,0.4);pointer-events:none;animation:ze-max-toast-fade 2.4s ease forwards}
.ze-max-toast-dot{color:#10b981;font-size:14px;line-height:1}
@keyframes ze-max-toast-fade{0%{opacity:0;transform:translate(-50%,-6px)}8%{opacity:1;transform:translate(-50%,0)}85%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,-6px)}}
@media (prefers-reduced-motion:reduce){.ze-max-toast{animation:none}}
@media (max-width:640px){.ze-max-row-label{width:84px}.ze-max-panel-body{padding:12px 12px 20px}}
`

      /* ───────────────────────── 装配 ───────────────────────── */

      function apply(ctx) {
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return
        if (!React || !h) return

        const store = createStore()
        /* `layout` 服务在 apply 时可能还没就绪（宿主按依赖顺序装配），所以留一个惰性取法。 */
        store.resolveLayout = () => {
          try {
            return ctx.get && typeof ctx.get === 'function' ? ctx.get('layout') : null
          } catch {
            return null
          }
        }
        store.layout = store.resolveLayout()
        const PanelIcon = makePanelIcon(store)
        const PanelPage = makePanel(store)
        const MicroToast = makeMicroToast(store)

        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.plugin = 'ze-max'
          style.textContent = CSS
          document.head.append(style)

          const offs = [
            /* 侧栏图标座席：id 必须与 main 的 key 一致，宿主点图标就切 main 的 key。 */
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 32, label: () => 'Ze Max' }, PanelIcon),
            ),
            ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, PanelPage)),
            ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'ze-max-toast', order: 999 }, MicroToast)),
          ]

          const onReady = () => {
            store.refresh().catch(() => {})
          }
          const timer = setTimeout(onReady, 400)

          return () => {
            clearTimeout(timer)
            for (const off of offs) {
              try {
                off()
              } catch (e) { console.debug('[Ze Max] 注销监听器失败：', e?.message ?? e) }
            }
            style.remove()
            store.dispose()
          }
        }, 'ze-max: slots')
      }

      return { apply, inject: ['slots'], name: 'ze-max' }
    },
  })
}