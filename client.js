window.__ModuleLoader__.load({
  id: 'dsh-restart-button',
  factory(require) {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useSyncExternalStore } = React

    const NS = 'dsh-restart'
    const API = '/api/dsh-restart'
    const POLL_MS = 1_200
    const FETCH_TIMEOUT_MS = 8_000
    const RELOAD_TIMEOUT_MS = 120_000
    const SLOW_HINT_MS = 25_000
    const RESTART_MARKER_KEY = 'dsh-restart/pending-reload'
    /** 只有刚完成重启才展示回执通知；超过这个时间说明是上次启动的陈年回执。 */
    const RECEIPT_MAX_AGE_MS = 10 * 60 * 1_000
    const NOTICE_OK_MS = 8_000
    const NOTICE_WARN_MS = 15_000

    /* ------------------------------------------------------------------ i18n */

    const zh = {
      'footer.label': '重启 DSH',
      'footer.tooltip': '重启 DeepSeek Harness（退出后自动重新打开）',
      'dialog.title': '重启 DeepSeek Harness',
      'dialog.body': '应用会先完全退出，然后自动重新打开。未保存的输入会丢失。',
      'dialog.mode.desktop': '当前形态：桌面应用（整应用重启）',
      'dialog.mode.cli': '当前形态：dsh web（替换服务端进程）',
      'dialog.checking': '正在检查运行环境…',
      'dialog.busy': '正在退出，请稍候…',
      'dialog.waiting': '已请求重启，正在等待新的进程接管…',
      'dialog.slow': '还没有回来；若出现「退出 DeepSeek Harness？」确认框，请选择「退出」。',
      'dialog.confirm': '重启',
      'dialog.force': '仍然重启',
      'dialog.cancel': '取消',
      'dialog.close': '关闭',
      'dialog.unsupported': '当前运行环境无法自行重启，请手动退出后重新打开。',
      'dialog.dryRun': '当前处于干跑模式，没有真的重启（详见主机日志）。',
      'dialog.installing': '插件正在安装或卸载，完成后再重启。',
      'dialog.busySummary': '检测到 {summary}。重启会中断它们。',
      'dialog.listSeparator': '、',
      'busy.tasks': '{count} 个进行中的任务',
      'busy.jobs': '{count} 个后台作业',
      'notice.ok': 'DSH 已重启完成，用时 {seconds} 秒。',
      'notice.okGeneric': 'DSH 已重启完成。',
      'notice.cancelled': '上次重启已取消，DSH 未退出。',
      'notice.failed': '上次重启未完成：{reason}。详情见主机日志：{log}',
      'reason.quit-not-confirmed': '退出确认被取消或超时',
      'reason.relaunch-failed': '未能拉起新的 DSH 实例，请手动打开',
      'reason.process-table-unreadable': '进程状态不可读，无法确认重启结果',
      'reason.helper-exited': '重启助手在开始前退出',
      'reason.spawn-failed': '重启助手启动失败',
      'reason.helper-error': '重启助手执行异常',
      'reason.unsupported-platform': '当前平台不支持',
      'reason.unknown': '未知原因',
      'error.forbidden': '请求被拒绝：只允许本机页面调用。',
      'error.unauthorized': '这个页面没有被 DSH 授权，请刷新页面或重新打开应用后再试。',
      'error.token': '校验失败：请关闭弹窗后重新点击按钮再试。',
      'error.spawn': '助手启动失败，未能执行重启。',
      'error.helper': '重启助手异常退出，本次未执行重启；详情见主机日志。',
      'error.alreadyFinished': '上一次重启请求已结束，但进程没有更换（重启未生效），请重新点击「重启」。',
      'error.reloadTimeout': '等待超时，请手动刷新页面或重新打开应用。',
      'error.generic': '重启失败。',
    }

    const en = {
      'footer.label': 'Restart DSH',
      'footer.tooltip': 'Restart DeepSeek Harness (it quits and reopens itself)',
      'dialog.title': 'Restart DeepSeek Harness',
      'dialog.body': 'The app will quit completely and reopen itself. Unsaved input is lost.',
      'dialog.mode.desktop': 'Current mode: desktop app (full restart)',
      'dialog.mode.cli': 'Current mode: dsh web (server process replaced)',
      'dialog.checking': 'Checking the runtime…',
      'dialog.busy': 'Quitting, please wait…',
      'dialog.waiting': 'Restart requested; waiting for the new process…',
      'dialog.slow': 'Still not back. If a "Quit DeepSeek Harness?" dialog is open, choose Quit.',
      'dialog.confirm': 'Restart',
      'dialog.force': 'Restart anyway',
      'dialog.cancel': 'Cancel',
      'dialog.close': 'Close',
      'dialog.unsupported': 'This runtime cannot restart itself; quit and reopen the app manually.',
      'dialog.dryRun': 'Dry-run mode is on: nothing was restarted (see the host log).',
      'dialog.installing': 'A plugin installation or removal is in progress. Restart after it finishes.',
      'dialog.busySummary': 'Detected {summary}. Restarting will interrupt them.',
      'dialog.listSeparator': ', ',
      'busy.tasks': '{count} running task(s)',
      'busy.jobs': '{count} background job(s)',
      'notice.ok': 'DSH restarted successfully in {seconds}s.',
      'notice.okGeneric': 'DSH restarted successfully.',
      'notice.cancelled': 'The previous restart was cancelled; DSH stayed open.',
      'notice.failed': 'The previous restart did not finish: {reason}. See the host log: {log}',
      'reason.quit-not-confirmed': 'quit confirmation cancelled or timed out',
      'reason.relaunch-failed': 'the new DSH instance could not be launched; open it manually',
      'reason.process-table-unreadable': 'process state was unreadable, so the outcome is unknown',
      'reason.helper-exited': 'the restart helper exited before starting',
      'reason.spawn-failed': 'the restart helper could not be started',
      'reason.helper-error': 'the restart helper failed unexpectedly',
      'reason.unsupported-platform': 'this platform is not supported',
      'reason.unknown': 'unknown reason',
      'error.forbidden': 'Request refused: only local pages may call this.',
      'error.unauthorized': 'This page is not authorised by DSH. Reload the page or reopen the app and try again.',
      'error.token': 'Verification failed: close the dialog and click the button again.',
      'error.spawn': 'The helper could not be started, so nothing was restarted.',
      'error.helper': 'The restart helper exited before doing anything; see the host log for details.',
      'error.alreadyFinished': 'The previous restart request ended without replacing the process. Please try restarting again.',
      'error.reloadTimeout': 'Timed out. Reload the page or reopen the app manually.',
      'error.generic': 'Restart failed.',
    }

    const fmt = (t, key, params) =>
      Object.entries(params ?? {}).reduce(
        (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
        t(key),
      )

    const describeBusy = (t, busy) => {
      const parts = []
      if (Number.isFinite(busy?.tasks) && busy.tasks > 0) {
        parts.push(fmt(t, 'busy.tasks', { count: busy.tasks }))
      }
      if (Number.isFinite(busy?.jobs) && busy.jobs > 0) {
        parts.push(fmt(t, 'busy.jobs', { count: busy.jobs }))
      }
      return parts.length === 0 ? null : fmt(t, 'dialog.busySummary', { summary: parts.join(t('dialog.listSeparator')) })
    }

    const describeReceiptReason = (t, reason) => {
      const known = new Set([
        'quit-not-confirmed',
        'relaunch-failed',
        'process-table-unreadable',
        'helper-exited',
        'spawn-failed',
        'helper-error',
        'unsupported-platform',
      ])
      return t(`reason.${known.has(reason) ? reason : 'unknown'}`)
    }

    /** 终态回执 => 通知文案；仍在进行中的回执不产生通知。 */
    const describeReceiptNotice = (t, receipt) => {
      if (receipt === null || typeof receipt !== 'object') return null
      if (receipt.state === 'succeeded') {
        const text = Number.isFinite(receipt.durationMs)
          ? fmt(t, 'notice.ok', { seconds: Math.max(1, Math.round(receipt.durationMs / 1000)) })
          : t('notice.okGeneric')
        return { tone: 'ok', text }
      }
      if (receipt.state === 'cancelled') return { tone: 'warn', text: t('notice.cancelled') }
      if (receipt.state === 'failed') {
        const log = typeof receipt.logPath === 'string' && receipt.logPath !== '' ? receipt.logPath : '—'
        return {
          tone: 'warn',
          text: fmt(t, 'notice.failed', { reason: describeReceiptReason(t, receipt.reason), log }),
        }
      }
      return null
    }

    /* ----------------------------------------------------------------- store */

    // Every update replaces the snapshot object: React only re-renders when the
    // value returned by getSnapshot is a new reference, so mutating one object
    // in place would leave the dialog permanently stale (it opens late and then
    // never closes).
    const initial = Object.freeze({
      open: false,
      phase: 'idle',
      status: null,
      error: null,
      errorDetail: null,
      slow: false,
      busy: null,
      notice: null,
    })
    let store = initial
    const listeners = new Set()

    const emit = () => {
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch {}
      }
    }
    const patch = (next) => {
      store = Object.freeze({ ...store, ...next })
      emit()
    }
    const subscribe = (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    const snapshot = () => store

    // Generation counter: every reset/openDialog/requestRestart bumps it, so
    // stale async responses from a previous operation are silently discarded.
    let generation = 0
    let pollTimer = null
    let slowTimer = null
    let noticeTimer = null
    const clearTimers = () => {
      if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null }
      if (slowTimer !== null) { clearTimeout(slowTimer); slowTimer = null }
    }
    const showNotice = (notice) => {
      if (noticeTimer !== null) clearTimeout(noticeTimer)
      patch({ notice })
      noticeTimer = setTimeout(() => {
        noticeTimer = null
        if (store.notice === notice) patch({ notice: null })
      }, notice.tone === 'ok' ? NOTICE_OK_MS : NOTICE_WARN_MS)
      noticeTimer?.unref?.()
    }
    const dismissNotice = () => {
      if (noticeTimer !== null) { clearTimeout(noticeTimer); noticeTimer = null }
      patch({ notice: null })
    }

    const reset = () => {
      generation += 1
      clearTimers()
      patch({ open: false, phase: 'idle', status: null, error: null, errorDetail: null, slow: false, busy: null })
    }

    /**
     * 重启期间当前页面必然处于「旧文档」状态。Electron 可能直接从缓存恢复旧
     * index.html，其 __DSH_BOOT__ 指向的插件 bundle 版本戳在新 Host 上已不存在。
     * 用一次性 query 强制取新文档；sessionStorage 只放发起前的身份与时间，用于
     * 新页面回来后展示上一次重启的回执，不携带 token 或任何进程信息。
     */
    const markPendingReload = (previous) => {
      try {
        window.sessionStorage?.setItem(
          RESTART_MARKER_KEY,
          JSON.stringify({ fromHostPid: previous.hostPid ?? null, fromBootId: previous.bootId ?? null, at: Date.now() }),
        )
      } catch {}
    }
    const consumePendingReload = () => {
      try {
        const raw = window.sessionStorage?.getItem(RESTART_MARKER_KEY)
        if (typeof raw !== 'string' || raw === '') return null
        window.sessionStorage.removeItem(RESTART_MARKER_KEY)
        const marker = JSON.parse(raw)
        if (marker === null || typeof marker !== 'object' || !Number.isFinite(marker.at)) return null
        if (Date.now() - marker.at < 0 || Date.now() - marker.at > RECEIPT_MAX_AGE_MS) return null
        return marker
      } catch {
        return null
      }
    }
    const reloadPage = (previous) => {
      markPendingReload(previous)
      try {
        const location = window.location
        if (typeof location?.replace === 'function' && typeof location.href === 'string' && location.href !== '') {
          const url = new URL(location.href)
          url.searchParams.set('dsh-restart-reload', String(Date.now()))
          location.replace(url.toString())
          return
        }
      } catch {}
      window.location.reload()
    }
    const hostChanged = (value, previous) =>
      value.hostPid !== previous.hostPid ||
      (typeof previous.bootId === 'string' &&
        previous.bootId !== '' &&
        typeof value.bootId === 'string' &&
        value.bootId !== '' &&
        value.bootId !== previous.bootId)

    /* ---------------------------------------------------------------- bridge */

    const callBridge = async (verb, payload) => {
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      const timer =
        controller === undefined ? undefined : setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      try {
        const response = await fetch(`${API}/${verb}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload ?? {}),
          ...(controller === undefined ? {} : { signal: controller.signal }),
        })
        let body
        try {
          body = await response.json()
        } catch {
          body = undefined
        }
        return { status: response.status, body }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    const describeFailure = (t, result) => {
      const code = result?.body?.error?.code
      if (code === 'bridge/unauthorized') return t('error.unauthorized')
      if (code === 'bridge/forbidden' || code === 'restart/forbidden') return t('error.forbidden')
      if (code === 'bridge/bad-token') return t('error.token')
      if (code === 'restart/spawn-failed') return t('error.spawn')
      if (code === 'restart/helper-exited') return t('error.helper')
      if (code === 'restart/unsupported') return t('dialog.unsupported')
      if (code === 'restart/installation-in-progress') return t('dialog.installing')
      const message = result?.body?.error?.message
      return typeof message === 'string' && message !== '' ? message : t('error.generic')
    }

    // `watchIdle` 用于 202 alreadyRequested（另一个标签页/上一轮已发起）：此时宿主
    // 可能早已放行守卫（helper 快速退出），若 status 报 restarting=false 且 hostPid
    // 未变，说明那次重启没有生效——立即报错，不要空等 120s 超时。
    const watchForReplacement = (t, previous, gen, { watchIdle = false, restartId = null } = {}) => {
      const startedAt = Date.now()
      const tick = async () => {
        if (gen !== generation) return // operation was cancelled
        if (Date.now() - startedAt > RELOAD_TIMEOUT_MS) {
          patch({ phase: 'error', error: t('error.reloadTimeout'), errorDetail: 'restart/reload-timeout', slow: false })
          return
        }
        try {
          const result = await callBridge('status', {})
          if (gen !== generation) return
          const value = result.body?.value
          if (result.status === 200 && value !== undefined) {
            if (hostChanged(value, previous)) {
              reloadPage(previous)
              return
            }
            const receipt = value.lastRestart
            if (
              typeof restartId === 'string' &&
              receipt !== null &&
              typeof receipt === 'object' &&
              receipt.id === restartId &&
              (receipt.state === 'failed' || receipt.state === 'cancelled')
            ) {
              clearTimers()
              const detail = describeReceiptNotice(t, receipt)
              patch({
                phase: 'error',
                error: detail?.text ?? t('error.generic'),
                errorDetail: `restart/${receipt.state}`,
                slow: false,
              })
              return
            }
            if (watchIdle && value.restarting !== true) {
              clearTimers()
              patch({ phase: 'error', error: t('error.alreadyFinished'), errorDetail: 'restart/already-finished', slow: false })
              return
            }
          }
        } catch {}
        if (gen !== generation) return
        pollTimer = setTimeout(tick, POLL_MS)
      }
      pollTimer = setTimeout(tick, POLL_MS)
    }

    const requestRestart = async (t, { force = false } = {}) => {
      const gen = ++generation
      clearTimers()
      const previous = {
        hostPid: store.status?.hostPid ?? null,
        bootId: store.status?.bootId ?? null,
      }
      const token = store.status?.token
      patch({ phase: 'starting', error: null, errorDetail: null, slow: false, busy: null })
      let result
      try {
        result = await callBridge('restart', { token, ...(force ? { force: true } : {}) })
      } catch {
        if (gen !== generation) return
        patch({ phase: 'error', error: t('error.generic'), errorDetail: 'network', slow: false })
        return
      }
      if (gen !== generation) return // user closed the dialog while we waited
      if (result.status === 409 && result.body?.error?.code === 'restart/busy') {
        patch({ phase: 'busy', busy: result.body.busy ?? null, error: null, errorDetail: null, slow: false })
        return
      }
      if (result.status !== 202 && result.status !== 200) {
        patch({ phase: 'error', error: describeFailure(t, result), errorDetail: result.body?.error?.code ?? null, slow: false })
        return
      }
      if (result.body?.value?.dryRun === true && result.body?.value?.accepted !== true) {
        patch({
          phase: 'error',
          error: t('dialog.dryRun'),
          errorDetail: 'restart/dry-run',
          slow: false,
        })
        return
      }
      const alreadyRequested = result.body?.value?.alreadyRequested === true
      const restartId = typeof result.body?.value?.restartId === 'string' ? result.body.value.restartId : null
      patch({ phase: 'waiting' })
      slowTimer = setTimeout(() => {
        if (gen !== generation) return
        if (store.phase === 'waiting') patch({ slow: true })
      }, SLOW_HINT_MS)
      watchForReplacement(t, previous, gen, { watchIdle: alreadyRequested, restartId })
    }

    const openDialog = async (t) => {
      const gen = ++generation
      clearTimers()
      patch({ open: true, phase: 'checking', status: null, error: null, errorDetail: null, slow: false, busy: null })
      try {
        const result = await callBridge('status', {})
        if (gen !== generation) return
        const value = result.body?.value
        if (result.status !== 200 || value === undefined) {
          patch({ phase: 'error', error: describeFailure(t, result), errorDetail: result.body?.error?.code ?? null })
          return
        }
        patch({ status: value, phase: 'confirm' })
      } catch {
        if (gen !== generation) return
        patch({ phase: 'error', error: t('error.generic'), errorDetail: 'network' })
      }
    }

    /* -------------------------------------------------------------------- ui */

    const icon = (size) =>
      h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M20 12a8 8 0 1 1-2.34-5.66' }),
        h('path', { d: 'M20 4v5h-5' }),
      )

    const noticeStyle = (tone) => ({
      margin: '10px 0 0',
      fontSize: 12,
      lineHeight: '18px',
      color: tone === 'error' ? 'var(--dsw-alias-state-error-primary, #dc2626)' : 'var(--dsw-alias-label-secondary, #6b7280)',
    })

    const Notice = ({ tone = 'muted', children }) => h('p', { style: noticeStyle(tone) }, children)

    const plainButton = {
      appearance: 'none',
      border: 'none',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      display: 'flex',
      alignItems: 'center',
      cursor: 'pointer',
      borderRadius: 8,
    }

    const FooterAction = (props) => {
      useSyncExternalStore(subscribeLocale, getLocaleActive, getLocaleActive)
      const state = useSyncExternalStore(subscribe, snapshot, snapshot)
      const t = ctxLocale.bind(NS)
      const compact = props?.wide === false
      const busy = state.phase === 'starting' || state.phase === 'waiting' || state.phase === 'busy'
      return h(
        'button',
        {
          type: 'button',
          'data-dsh-restart-button': '',
          'aria-label': t('footer.tooltip'),
          title: t('footer.tooltip'),
          'aria-busy': busy ? 'true' : 'false',
          // Locking the button keeps a second click from clobbering the
          // waiting state (openDialog would patch the phase back to
          // 'checking'/'confirm') and from starting a second poll loop.
          disabled: busy,
          onClick: () => {
            if (busy) return
            openDialog(ctxLocale.bind(NS))
          },
          style: {
            ...plainButton,
            justifyContent: compact ? 'center' : 'flex-start',
            // Mirror the shell's own footer action geometry so both buttons line
            // up: 42px row, 2px side inset, 12px leading padding, 6px icon gap,
            // 12px radius. Width stays auto so the row stretches inside the
            // stacked container without the old 4px bleed.
            gap: compact ? 0 : 6,
            width: compact ? 36 : 'auto',
            height: compact ? 36 : 42,
            margin: compact ? '3px 0' : '4px 2px',
            padding: compact ? 0 : '0 9px 0 12px',
            borderRadius: 12,
            opacity: busy ? 0.7 : 1,
          },
        },
        h('span', { style: { display: 'inline-flex', flex: 'none', width: compact ? 18 : 16 } }, icon(compact ? 18 : 16)),
        compact
          ? null
          : h(
              'span',
              {
                style: {
                  fontSize: 14,
                  lineHeight: '22px',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                },
              },
              t('footer.label'),
            ),
      )
    }

    /* ------------------------------------------------------------------ slot */

    const closeButton = (t, onClose) =>
      h(
        'button',
        {
          type: 'button',
          'data-dsh-restart-close': '',
          'aria-label': t('dialog.close'),
          title: t('dialog.close'),
          onClick: onClose,
          style: {
            ...plainButton,
            width: 24,
            height: 24,
            justifyContent: 'center',
            fontSize: 16,
            lineHeight: '16px',
            opacity: 0.7,
            flex: 'none',
          },
        },
        '×',
      )

    const Dialog = () => {
      useSyncExternalStore(subscribeLocale, getLocaleActive, getLocaleActive)
      const state = useSyncExternalStore(subscribe, snapshot, snapshot)
      const t = ctxLocale.bind(NS)
      const open = state.open === true
      const supported = state.status?.supported === true
      const busy = state.phase === 'starting' || state.phase === 'waiting'
      const canConfirm = state.phase === 'confirm' && supported
      const canForce = state.phase === 'busy'
      const busySummary =
        state.phase === 'busy'
          ? describeBusy(t, state.busy)
          : state.phase === 'confirm' && state.status?.busy?.active === true
            ? describeBusy(t, state.status.busy)
            : null

      const onConfirm = useCallback(() => {
        requestRestart(ctxLocale.bind(NS))
      }, [])
      const onClose = useCallback(() => {
        reset()
      }, [])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            reset()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [open])

      if (!open) {
        if (state.notice === null || typeof state.notice !== 'object' || typeof state.notice.text !== 'string') {
          return null
        }
        return h(
          'div',
          {
            role: 'status',
            'data-dsh-restart-notice': state.notice.tone === 'ok' ? 'ok' : 'warn',
            style: {
              position: 'fixed',
              right: 24,
              bottom: 24,
              zIndex: 2_147_483_000,
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              maxWidth: 'min(460px, 90vw)',
              padding: '10px 12px 10px 14px',
              borderRadius: 12,
              border: '1px solid var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
              borderLeft: `3px solid ${state.notice.tone === 'ok' ? 'var(--dsw-alias-status-success, #16a34a)' : 'var(--dsw-alias-state-error-primary, #dc2626)'}`,
              background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
              color: 'var(--dsw-alias-label-primary, #1f2328)',
              boxShadow: '0 10px 30px rgba(0, 0, 0, 0.16)',
              fontFamily: 'inherit',
              fontSize: 13,
              lineHeight: '20px',
              wordBreak: 'break-word',
            },
          },
          h('span', { style: { flex: 1 } }, state.notice.text),
          h(
            'button',
            {
              type: 'button',
              'data-dsh-restart-notice-close': '',
              'aria-label': t('dialog.close'),
              title: t('dialog.close'),
              onClick: dismissNotice,
              style: { ...plainButton, flex: 'none', width: 20, height: 20, justifyContent: 'center', fontSize: 15, opacity: 0.7 },
            },
            '×',
          ),
        )
      }

      const panel = h(
        'div',
        {
          role: 'dialog',
          'aria-modal': 'true',
          'data-dsh-restart-dialog': '',
          onMouseDown: (event) => event.stopPropagation(),
          style: {
            pointerEvents: 'auto',
            width: 'min(420px, 92vw)',
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #1f2328)',
            border: '1px solid var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
            borderRadius: 14,
            padding: 18,
            boxShadow: '0 12px 40px rgba(0, 0, 0, 0.18)',
            fontFamily: 'inherit',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', gap: 12 } },
          h('h2', { style: { margin: 0, flex: 1, fontSize: 16, fontWeight: 600 } }, t('dialog.title')),
          closeButton(t, onClose),
        ),
        h('p', { style: { margin: '8px 0 0', fontSize: 13, lineHeight: '20px' } }, t('dialog.body')),
        state.phase === 'checking' ? h(Notice, null, t('dialog.checking')) : null,
        state.status?.mode === 'desktop' || state.status?.mode === 'cli'
          ? h('p', { style: { margin: '6px 0 0', fontSize: 12, lineHeight: '18px', opacity: 0.8 } }, t(`dialog.mode.${state.status.mode}`))
          : null,
        state.phase === 'starting' ? h(Notice, null, t('dialog.busy')) : null,
        state.phase === 'waiting' ? h(Notice, null, t('dialog.waiting')) : null,
        state.slow ? h(Notice, null, t('dialog.slow')) : null,
        busySummary === null ? null : h(Notice, null, busySummary),
        state.phase === 'error' && typeof state.error === 'string' ? h(Notice, { tone: 'error' }, state.error) : null,
        state.phase === 'confirm' && supported === false ? h(Notice, { tone: 'error' }, t('dialog.unsupported')) : null,
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 } },
          h(
            'button',
            {
              type: 'button',
              'data-dsh-restart-cancel': '',
              onClick: onClose,
              style: {
                ...plainButton,
                border: '1px solid var(--dsw-alias-border-l3, rgba(0,0,0,0.16))',
                padding: '0 12px',
                height: 32,
                fontSize: 13,
                justifyContent: 'center',
              },
            },
            t('dialog.cancel'),
          ),
          canConfirm || canForce
            ? h(
                'button',
                {
                  type: 'button',
                  'data-dsh-restart-confirm': '',
                  onClick: canForce ? () => requestRestart(ctxLocale.bind(NS), { force: true }) : onConfirm,
                  style: {
                    ...plainButton,
                    background: 'var(--dsw-alias-button-primary-fill, #1f2328)',
                    color: 'var(--dsw-alias-label-primary-foreground, #fff)',
                    border: '1px solid transparent',
                    padding: '0 14px',
                    height: 32,
                    fontSize: 13,
                    fontWeight: 600,
                    justifyContent: 'center',
                  },
                },
                canForce ? t('dialog.force') : t('dialog.confirm'),
              )
            : null,
        ),
      )

      return h(
        'div',
        {
          'data-dsh-restart-backdrop': '',
          onMouseDown: () => reset(),
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2_147_483_000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.34)',
            // shell.overlay is click-through by default; without this the panel
            // is visible but unreachable and the backdrop swallows every click.
            pointerEvents: 'auto',
          },
        },
        panel,
      )
    }

    /* ----------------------------------------------------------------- apply */

    let ctxLocale
    // 在 apply() 里绑定一次并复用：每次 render 现调 .bind() 会产生新函数引用，
    // useSyncExternalStore 会因此每次渲染都退订重订（changelog 2.4.1 要的稳定引用）。
    let subscribeLocale
    let getLocaleActive

    /**
     * 刚从重启后的页面回来：确认当前宿主确实换了实例，再把最后一轮回执显示成
     * 一条短暂通知。回执缺失时只报成功，不猜测失败原因。
     */
    const checkReloadOutcome = async (pending) => {
      const previous = { hostPid: pending.fromHostPid ?? null, bootId: pending.fromBootId ?? null }
      let result
      try {
        result = await callBridge('status', {})
      } catch {
        return
      }
      const value = result.body?.value
      if (result.status !== 200 || value === undefined || !hostChanged(value, previous)) return
      const t = ctxLocale.bind(NS)
      const notice = describeReceiptNotice(t, value.lastRestart) ?? { tone: 'ok', text: t('notice.okGeneric') }
      showNotice(notice)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctxLocale = ctx.locale
        subscribeLocale = ctx.locale.subscribe.bind(ctx.locale)
        getLocaleActive = () => ctxLocale.getSnapshot().active
        const pending = consumePendingReload()
        if (pending !== null) {
          Promise.resolve()
            .then(() => checkReloadOutcome(pending))
            .catch(() => {})
        }

        ctx.effect(() => {
          const offZh = ctx.locale.register(NS, 'zh', zh)
          const offEn = ctx.locale.register(NS, 'en', en)
          return () => {
            offZh()
            offEn()
          }
        }, 'dsh-restart: dictionaries')

        // The host renders sidebar footer actions in a nowrap flex row, and the
        // slot wrapper itself is `display: contents`, so two full-width
        // occupants land side by side and overlap. Stack the owning container.
        ctx.effect(() => {
          // Non-DOM hosts (the unit tests, plain node) must stay a no-op.
          if (typeof document === 'undefined') return () => {}
          const style = document.createElement('style')
          style.dataset.plugin = 'dsh-restart-button'
          style.dataset.pluginCss = 'dsh-restart-button/sidebar-footer-stack.module.css'
          style.textContent =
            'div:has(> [data-slot="sidebar.footer.action"]),'
            + '[data-slot="sidebar.footer.action"]{flex-direction:column;align-items:stretch}'
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-restart: footer stack')

        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'dsh-restart',
              order: 900,
              label: () => ctx.locale.bind(NS)('footer.label'),
            },
            FooterAction,
          ),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'dsh-restart-dialog' }, Dialog),
        )
      },
    }

  },
})
