/**
 * Ze Max —— 极简纯净客户端 (Web / Electron / Mobile)
 *
 * 核心哲学：
 *   - 零大弹窗、零多余标签页、零移动端遮挡；
 *   - 侧栏轻量状态图标，与宿主侧栏控件同一尺寸基线（18px 图标 / 36px 命中区）；
 *   - 点击触发 1.8 秒自动淡出的极简微胶囊 Toast（非侵入式反馈）；
 *   - 纯净、无感、常驻生效。
 *
 * 加载契约：DSH 客户端的插件 bundle 由 window.__ModuleLoader__.load() 以工厂函数
 * 形式注册，模块 id 必须等于包名。此处不能使用顶层 ESM 语法（export / import），
 * 否则整段脚本会以 `Unexpected token 'export'` 失败、整个条目无法激活。
 */

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
  id: 'ze-max',
  factory: (require) => {
    let React
    try {
      React = require('react')
    } catch {}
    if (!React && typeof window !== 'undefined') React = window.React

    const h = React && React.createElement

    /* ───────────────────────── 极简微状态 Store ───────────────────────── */
    function createStore() {
      let state = { active: true, toast: '', toastVisible: false }
      const listeners = new Set()
      let toastTimer = null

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
        toastTimer = setTimeout(() => setState({ toastVisible: false }), 1800)
      }

      const dispose = () => {
        if (toastTimer) clearTimeout(toastTimer)
        toastTimer = null
        listeners.clear()
      }

      return { useStore, showToast, dispose }
    }

    /* ───────────────────────── 侧栏图标 ───────────────────────── */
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

    /* ───────────────────────── 侧栏按钮 ───────────────────────── */
    function makeSidebarButton(store) {
      return function SidebarButton() {
        const handleClick = (event) => {
          if (event && event.preventDefault) event.preventDefault()
          store.showToast('● Ze Max 运行中 · 纯净模式 (v1.0.0)')
        }

        return h(
          'button',
          {
            type: 'button',
            title: 'Ze Max 纯净模式运行中',
            'aria-label': 'Ze Max',
            onClick: handleClick,
            className: 'ze-max-trigger',
          },
          h(ZeMaxIcon),
        )
      }
    }

    /* ───────────────────────── 极简微胶囊 Toast ───────────────────────── */
    function makeMicroToast(store) {
      return function MicroToast() {
        const state = store.useStore()
        if (!state.toastVisible || !state.toast) return null

        return h(
          'div',
          { className: 'ze-max-toast', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'ze-max-toast-dot' }, '●'),
          h('span', null, state.toast),
        )
      }
    }

    const CSS = `
.ze-max-trigger{display:flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;border:0;border-radius:10px;background:transparent;color:inherit;cursor:pointer;box-sizing:border-box;transition:background-color .15s ease}
.ze-max-trigger:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}
.ze-max-trigger:focus-visible{outline:2px solid var(--dsw-alias-border-accent,#10b981);outline-offset:1px}
.ze-max-icon{display:block;flex:none;color:var(--dsw-alias-text-accent,#10b981)}
.ze-max-toast{position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:9999;display:flex;align-items:center;gap:8px;max-width:min(520px,calc(100vw - 32px));padding:7px 18px;border-radius:20px;background:rgba(17,24,39,0.92);backdrop-filter:blur(12px);color:#f9fafb;font-size:12px;font-weight:500;letter-spacing:.4px;border:1px solid rgba(16,185,129,0.35);box-shadow:0 8px 24px rgba(0,0,0,0.4);pointer-events:none;animation:ze-max-toast-fade 1.8s ease forwards}
.ze-max-toast-dot{color:#10b981;font-size:14px;line-height:1}
@keyframes ze-max-toast-fade{0%{opacity:0;transform:translate(-50%,-6px)}12%{opacity:1;transform:translate(-50%,0)}80%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,-6px)}}
@media (prefers-reduced-motion:reduce){.ze-max-toast{animation:none}}
`

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return
      if (!React || !h) return

      const store = createStore()
      const SidebarButton = makeSidebarButton(store)
      const MicroToast = makeMicroToast(store)

      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = 'ze-max'
        style.textContent = CSS
        document.head.append(style)

        const offs = [
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register(
              { name: 'sidebar.footer.action', id: 'ze-max-button', order: 40, label: 'Ze Max' },
              SidebarButton,
            ),
          ),
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: 'ze-max-toast', order: 999 },
              MicroToast,
            ),
          ),
        ]

        return () => {
          for (const off of offs) {
            try {
              off()
            } catch {}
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
