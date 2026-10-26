/**
 * Ze Max —— 极简纯净客户端 (Web / Electron / Mobile)
 *
 * 核心哲学：
 *   - 零大弹窗、零多余标签页、零移动端遮挡；
 *   - 侧栏轻量状态图标，与原生/邻近应用保持统一尺寸基线（42px 桌面端 / 36px 折叠轨）；
 *   - 点击触发 1.8 秒自动淡出的极简微胶囊 Toast（非侵入式反馈）；
 *   - 纯净、无感、常驻生效。
 */

export default {
  id: 'ze-max',
  apply(ctx) {
    if (!ctx || !ctx.slots) return

    const React = ctx.React || window.React
    if (!React) return
    const h = React.createElement

    let toastTimer = null

    // 极简微状态 Store
    let state = {
      active: true,
      toast: '',
      toastVisible: false,
    }

    const listeners = new Set()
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
      toastTimer = setTimeout(() => {
        setState({ toastVisible: false })
      }, 1800)
    }

    /* ───────────────────────── 侧栏图标 ───────────────────────── */
    const ZeMaxIcon = (props) => {
      const isRail = Boolean(props && props.isRail)
      const size = isRail ? 20 : 22
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.85,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: {
            display: 'block',
            margin: 'auto',
            color: '#10b981', // 鲜活翡翠绿，象征就绪与纯净
            filter: 'drop-shadow(0 0 2px rgba(16, 185, 129, 0.35))',
            transition: 'transform 0.15s ease, color 0.15s ease',
          },
        },
        // 闪电与护盾结合的极简矢量（象征突破与常驻守卫）
        h('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }),
        h('path', { d: 'M13 8l-3 4h4l-2 4', strokeWidth: 1.9, stroke: '#ecfdf5' }),
      )
    }

    /* ───────────────────────── 侧栏按钮 ───────────────────────── */
    const SidebarButton = (props) => {
      const isRail = Boolean(props && (props.isRail || props.collapsed))
      const handleClick = (e) => {
        if (e && e.preventDefault) e.preventDefault()
        showToast('● Ze Max 运行中 · 纯净模式 (v1.0.0)')
      }

      return h(
        'button',
        {
          type: 'button',
          title: 'Ze Max 纯净模式运行中',
          'aria-label': 'Ze Max',
          onClick: handleClick,
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: isRail ? '36px' : '42px',
            height: isRail ? '36px' : '42px',
            margin: isRail ? '4px auto' : '2px auto',
            padding: 0,
            borderRadius: isRail ? '50%' : '10px',
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            color: 'inherit',
            outline: 'none',
            boxSizing: 'border-box',
            transition: 'background-color 0.18s ease, transform 0.12s ease',
          },
          onMouseEnter: (e) => {
            e.currentTarget.style.backgroundColor = 'rgba(255, 255, 255, 0.08)'
            e.currentTarget.style.transform = 'scale(1.05)'
          },
          onMouseLeave: (e) => {
            e.currentTarget.style.backgroundColor = 'transparent'
            e.currentTarget.style.transform = 'scale(1)'
          },
        },
        h(ZeMaxIcon, { isRail }),
      )
    }

    /* ───────────────────────── 极简微胶囊 Toast ───────────────────────── */
    const MicroToast = () => {
      const s = useStore()
      if (!s.toastVisible || !s.toast) return null

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            top: '24px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 999999,
            padding: '7px 16px',
            borderRadius: '20px',
            background: 'rgba(17, 24, 39, 0.92)',
            backdropFilter: 'blur(12px)',
            color: '#ecfdf5',
            fontSize: '12px',
            fontWeight: 500,
            letterSpacing: '0.4px',
            border: '1px solid rgba(16, 185, 129, 0.35)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            animation: 'fadeInOut 1.8s ease forwards',
          },
        },
        h('span', { style: { color: '#10b981', fontSize: '14px' } }, '●'),
        h('span', null, s.toast),
      )
    }

    // 注册侧栏槽位（desktop 底部操作区）与全局 Toast 槽位
    ctx.slots.inject('sidebar.footer.action', () =>
      ctx.slots.register(
        { name: 'sidebar.footer.action', id: 'ze-max-button', order: 40, label: 'Ze Max' },
        (props) => h(SidebarButton, props),
      ),
    )

    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register(
        { name: 'shell.overlay', id: 'ze-max-toast', order: 999 },
        () => h(MicroToast),
      ),
    )
  },
}
