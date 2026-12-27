// Mount test for the client half of dsh-restart-button, using a tiny React-like
// renderer with hooks so the real component code runs unchanged.
import assert from 'node:assert'

const MODULE_ID = 'dsh-restart-button'
let loaded = null
const modules = {}

// ---- tiny React ----
let current = null
let dirty = false
let schedule = null

function createElement(type, props, ...children) {
  const flat = []
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...child)
    else flat.push(child)
  }
  return { type, props: { ...(props ?? {}), children: flat } }
}

function depsChanged(a, b) {
  if (a === undefined || b === undefined) return true
  if (a.length !== b.length) return true
  return a.some((value, index) => !Object.is(value, b[index]))
}

const React = {
  createElement,
  useState(initial) {
    const inst = current
    const index = inst.cursor++
    if (!(index in inst.state)) {
      inst.state[index] = typeof initial === 'function' ? initial() : initial
    }
    const setState = (next) => {
      const value = typeof next === 'function' ? next(inst.state[index]) : next
      if (Object.is(value, inst.state[index])) return
      inst.state[index] = value
      dirty = true
      schedule?.()
    }
    return [inst.state[index], setState]
  },
  useRef(initial) {
    const inst = current
    const index = inst.cursor++
    if (!(index in inst.refs)) inst.refs[index] = { current: initial }
    return inst.refs[index]
  },
  useCallback(fn, deps) {
    const inst = current
    const index = inst.cursor++
    const prev = inst.callbacks[index]
    if (prev === undefined || depsChanged(prev.deps, deps)) {
      inst.callbacks[index] = { fn, deps }
    }
    return inst.callbacks[index].fn
  },
  useEffect(fn, deps) {
    const inst = current
    const index = inst.cursor++
    const prev = inst.effects[index]
    inst.effects[index] = { fn, deps }
    const changed = prev === undefined || depsChanged(prev.deps, deps)
    if (changed) {
      prev?.cleanup?.()
      inst.pendingEffects.push(index)
    }
  },
  useSyncExternalStore(subscribeFn, getSnapshot) {
    const inst = current
    const index = inst.cursor++
    const value = getSnapshot()
    inst.storeValues = inst.storeValues ?? {}
    inst.storeValues[index] = value
    React.useEffect(
      () =>
        subscribeFn(() => {
          // Real React re-renders only when getSnapshot() returns a new value;
          // a store that mutates one object in place would silently never
          // update the UI, so the fake has to behave the same way.
          const next = getSnapshot()
          if (Object.is(next, inst.storeValues[index])) return
          dirty = true
          schedule?.()
        }),
      [subscribeFn, getSnapshot],
    )
    return value
  },
}

function renderOnce(component, props, inst) {
  const previous = current
  inst.cursor = 0
  inst.pendingEffects = []
  current = inst
  try {
    return component(props)
  } finally {
    current = previous
  }
}

function flushEffects(inst) {
  for (const index of inst.pendingEffects) {
    const slot = inst.effects[index]
    slot.cleanup = slot.fn() ?? undefined
  }
  inst.pendingEffects = []
}

function treeText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(treeText).join('')
  return (node.props?.children ?? []).map(treeText).join('')
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.props?.children ?? []) findAll(child, predicate, out)
  return out
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function mount(component, props) {
  const inst = { state: {}, refs: {}, callbacks: {}, effects: [], cursor: 0, pendingEffects: [], tree: null }
  let rerender = null
  const rerenderPromise = new Promise((resolve) => {
    rerender = resolve
  })
  void rerenderPromise
  schedule = () => {
    dirty = true
    rerender()
  }
  inst.tree = renderOnce(component, props, inst)
  flushEffects(inst)
  for (let round = 0; round < 16; round += 1) {
    await tick()
    await tick()
    if (!dirty) break
    dirty = false
    inst.tree = renderOnce(component, props, inst)
    flushEffects(inst)
  }
  return {
    inst,
    tree: inst.tree,
    rerender: async () => {
      dirty = false
      inst.tree = renderOnce(component, props, inst)
      flushEffects(inst)
      await tick()
      await tick()
      return inst.tree
    },
  }
}

// ---- module loader + ctx fakes ----
let reloads = 0
const reloadTargets = []
const sessionStorageValues = new Map()
globalThis.window = {
  __ModuleLoader__: {
    load: (definition) => {
      loaded = definition
    },
  },
  location: {
    href: 'http://127.0.0.1:53589/',
    reload: () => {
      reloads += 1
    },
    replace: (target) => {
      reloads += 1
      reloadTargets.push(target)
    },
  },
  sessionStorage: {
    getItem: (key) => sessionStorageValues.get(key) ?? null,
    setItem: (key, value) => {
      sessionStorageValues.set(key, String(value))
    },
    removeItem: (key) => {
      sessionStorageValues.delete(key)
    },
  },
  addEventListener: () => {},
  removeEventListener: () => {},
}
modules.react = React

const dictionaries = {}
const localeSnapshot = { active: 'zh', locales: ['en', 'zh'], revision: 0 }
let localeSubscribeCalls = 0
const localeSubscribers = new Set()
const locale = {
  bind: (ns) => (key) => dictionaries[ns]?.[localeSnapshot.active]?.[key] ?? key,
  register: (ns, lang, dict) => {
    dictionaries[ns] = dictionaries[ns] ?? {}
    dictionaries[ns][lang] = dict
    return () => {
      delete dictionaries[ns]?.[lang]
    }
  },
  subscribe: (fn) => {
    localeSubscribeCalls += 1
    localeSubscribers.add(fn)
    return () => localeSubscribers.delete(fn)
  },
  getSnapshot: () => localeSnapshot,
}

const injections = []
const registrations = []
const effects = []
const ctx = {
  locale,
  slots: {
    inject: (owner, register) => {
      injections.push(owner)
      const dispose = register()
      effects.push(dispose)
      return dispose
    },
    register: (descriptor, component) => {
      registrations.push({ descriptor, component })
      return () => {}
    },
  },
  effect: (fn) => {
    const dispose = fn()
    effects.push(dispose)
    return dispose
  },
}

const requests = []
let statusValue = {
  supported: true,
  mode: 'desktop',
  platform: 'darwin',
  hostPid: 4242,
  bootId: '4242-1000',
  mainPid: 4000,
  appPath: '/Applications/DeepSeek Harness.app',
  appId: 'com.deepseek.dsh',
  token: 'test-token-0123456789',
}
let statusStatus = 200
let restartStatus = 202
let restartBody = { ok: true, value: { accepted: true, mode: 'desktop', helperPid: 99, logPath: '/tmp/x.log' } }

globalThis.fetch = async (url, options = {}) => {
  requests.push({ url, options })
  if (url === '/api/dsh-restart/status') {
    return {
      ok: statusStatus < 300,
      status: statusStatus,
      json: async () => ({
        ok: statusStatus < 300,
        value: statusStatus < 300 ? statusValue : undefined,
        error: statusStatus < 300 ? undefined : { code: 'bridge/forbidden', message: 'nope' },
      }),
    }
  }
  if (url === '/api/dsh-restart/restart') {
    return { ok: restartStatus < 300, status: restartStatus, json: async () => restartBody }
  }
  throw new Error(`unexpected fetch ${url}`)
}

await import(new URL('../client.js', import.meta.url).href)
assert.ok(loaded, 'client module must call window.__ModuleLoader__.load')
assert.equal(loaded.id, MODULE_ID, `client module id must be the package name, got ${loaded.id}`)

const clientModule = loaded.factory((name) => {
  if (!(name in modules)) throw new Error(`unexpected require(${name})`)
  return modules[name]
})
assert.ok(clientModule, 'factory must return the client module')
assert.deepEqual(clientModule.inject, ['slots', 'locale'])
assert.equal(typeof clientModule.apply, 'function')
clientModule.apply(ctx)

assert.deepEqual(injections, ['sidebar.footer.action', 'shell.overlay'])
assert.equal(registrations.length, 2)
const footer = registrations.find((entry) => entry.descriptor.name === 'sidebar.footer.action')
const overlay = registrations.find((entry) => entry.descriptor.name === 'shell.overlay')
assert.ok(footer && overlay, 'both slots must be registered')
assert.equal(footer.descriptor.id, 'dsh-restart')
assert.equal(footer.descriptor.order, 900)
assert.equal(overlay.descriptor.id, 'dsh-restart-dialog')
console.log('ok: slot registrations', JSON.stringify([footer.descriptor, overlay.descriptor]))

const registered = dictionaries['dsh-restart']
assert.ok(registered?.zh?.['footer.label'] && registered.zh['dialog.title'])
assert.ok(registered?.en?.['footer.label'] && registered.en['dialog.confirm'])
console.log('ok: locale dictionaries registered (zh/en)')

const FooterAction = footer.component
const Dialog = overlay.component

// 1. Footer action renders with the localized label and tooltip.
let footerInstance = await mount(FooterAction, { wide: true })
let buttons = findAll(footerInstance.tree, (node) => node.type === 'button')
assert.equal(buttons.length, 1, 'button should render')
assert.match(treeText(footerInstance.tree), /重启 DSH/u)
assert.match(buttons[0].props['aria-label'], /重启 DeepSeek Harness/u)
console.log('ok: button renders in zh with localized label')

// 1b. DR-5: the locale subscribe/getSnapshot references must stay stable across
// renders; a fresh .bind() per render makes useSyncExternalStore re-subscribe.
const localeCallsBefore = localeSubscribeCalls
footerInstance = await mount(FooterAction, { wide: true })
assert.equal(localeSubscribeCalls, localeCallsBefore + 1, 'a fresh mount subscribes to the locale once')
await footerInstance.rerender()
await footerInstance.rerender()
assert.equal(
  localeSubscribeCalls,
  localeCallsBefore + 1,
  're-rendering must reuse the bound locale subscribe/getSnapshot references (no re-subscription churn)',
)
console.log('ok: locale subscription references stay stable across renders')

// 2. Click -> opens the dialog, which probes status and offers a confirm step.
await buttons[0].props.onClick()
await tick()
const dialogView = await mount(Dialog, {})
await tick()
const dialogLocaleCalls = localeSubscribeCalls
await dialogView.rerender()
assert.equal(localeSubscribeCalls, dialogLocaleCalls, 'the dialog must not re-subscribe to the locale on re-render')
assert.equal(findAll(dialogView.tree, (node) => node.type === 'button').length > 0, true, 'dialog buttons must render')
assert.match(treeText(dialogView.tree), /重启 DeepSeek Harness/u)
const confirmButton = findAll(dialogView.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
assert.ok(confirmButton, 'confirm button must be present')
const statusCalls = requests.filter((entry) => entry.url === '/api/dsh-restart/status').length
assert.equal(statusCalls, 1, 'opening the dialog must probe status once')
console.log('ok: dialog opens with a confirm step')

// 3. Confirm -> POST restart, then wait for the host pid to change and reload.
await confirmButton.props.onClick()
await tick()
const restartPost = requests.find((entry) => entry.url === '/api/dsh-restart/restart')
assert.ok(restartPost, 'restart POST must be issued')
assert.equal(restartPost.options.method, 'POST')
assert.equal(restartPost.options.headers['content-type'], 'application/json')
assert.equal(restartPost.options.body, JSON.stringify({ token: 'test-token-0123456789' }), 'the restart must echo the status token')

// Host still reports the old pid: no reload.
let confirmView = await mount(Dialog, {})
await tick()
assert.equal(reloads, 0, 'must not reload while the old host still answers')

// New host pid answers: reload.
statusValue = { ...statusValue, hostPid: 5252 }
await new Promise((resolve) => setTimeout(resolve, 1400))
for (let round = 0; round < 30 && reloads === 0; round += 1) {
  await new Promise((resolve) => setTimeout(resolve, 200))
}
assert.ok(reloads > 0, 'page must reload once the new host answers')
console.log('ok: confirm restarts and reloads when the host pid changes')
assert.match(reloadTargets.at(-1), /[?&]dsh-restart-reload=\d+/u, 'reload must append a one-time cache-busting query')
{
  const marker = JSON.parse(sessionStorageValues.get('dsh-restart/pending-reload'))
  assert.equal(marker.fromHostPid, 4242)
  assert.equal(marker.fromBootId, '4242-1000')
}

// 3c. While the restart is in flight the footer button is locked: a second
// click must not clobber the waiting state or start another poll loop.
const statusCallsWhileBusy = requests.filter((entry) => entry.url === '/api/dsh-restart/status').length
const busyFooter = await mount(FooterAction, { wide: true })
const busyButton = findAll(busyFooter.tree, (node) => node.type === 'button')[0]
assert.equal(busyButton.props.disabled, true, 'footer button must be disabled while a restart is in flight')
await busyButton.props.onClick()
await tick()
assert.equal(
  requests.filter((entry) => entry.url === '/api/dsh-restart/status').length,
  statusCallsWhileBusy,
  'clicking the busy footer must not probe status again',
)
console.log('ok: footer is locked while a restart is in flight')

// Reset through the dialog's own cancel so the next scenarios start from idle.
const waitingView = await mount(Dialog, {})
const waitingCancel = findAll(waitingView.tree, (node) => node.props?.['data-dsh-restart-cancel'] === '')[0]
assert.ok(waitingCancel, 'the waiting dialog must stay dismissable')
waitingCancel.props.onClick()

// 3b. Dry run: the host answers 200 with a plan and accepted:false. The dialog
// must say so immediately instead of waiting two minutes for a new host.
restartStatus = 200
restartBody = { ok: true, value: { accepted: false, dryRun: true, plan: { mode: 'desktop' } } }
statusValue = { ...statusValue, hostPid: 4242 }
statusStatus = 200
let footerForDryRun = await mount(FooterAction, { wide: true })
const dryRunOpen = findAll(footerForDryRun.tree, (node) => node.type === 'button')[0]
await dryRunOpen.props.onClick()
await tick()
let dryRunView = await mount(Dialog, {})
await tick()
const dryRunConfirm = findAll(dryRunView.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
assert.ok(dryRunConfirm, 'dry-run case must offer the confirm button')
await dryRunConfirm.props.onClick()
await tick()
dryRunView = await mount(Dialog, {})
assert.match(treeText(dryRunView.tree), /干跑模式/u, 'dry run must be reported, not waited on')
console.log('ok: dry run reports itself instead of waiting for a new host')

// 4. Rejected restart -> the dialog shows the error and stays retryable.
const callsBefore = requests.length
restartStatus = 409
restartBody = { ok: false, error: { code: 'restart/unsupported', message: 'cannot restart here' } }
statusValue = { ...statusValue, supported: true, hostPid: 4242 }
statusStatus = 200
// Reopen through the footer action so the dialog is back in its confirm step.
let footerForRejected = await mount(FooterAction, { wide: true })
const rejectedOpenButton = findAll(footerForRejected.tree, (node) => node.type === 'button')[0]
await rejectedOpenButton.props.onClick()
await tick()
let rejectedView = await mount(Dialog, {})
await tick()
let rejectedConfirm = findAll(rejectedView.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
assert.ok(rejectedConfirm, 'dialog must be open for the rejected case')
await rejectedConfirm.props.onClick()
await tick()
rejectedView = await mount(Dialog, {})
const rejectedText = treeText(rejectedView.tree)
assert.match(rejectedText, /无法自行重启/u)
console.log('ok: rejected restart shows the unsupported hint')

// 5. Unsupported target -> dialog explains it and the confirm is disabled.
statusValue = { ...statusValue, supported: false, mode: null }
statusStatus = 200
let footerForUnsupported = await mount(FooterAction, { wide: true })
let unsupportedButton = findAll(footerForUnsupported.tree, (node) => node.type === 'button')[0]
await unsupportedButton.props.onClick()
await new Promise((resolve) => setTimeout(resolve, 120))
let unsupportedView = await mount(Dialog, {})
await tick()
let unsupportedConfirm = findAll(unsupportedView.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
assert.equal(unsupportedConfirm, undefined, 'confirm must not be offered when the host cannot restart')
assert.match(treeText(unsupportedView.tree), /无法自行重启/u)
// The dialog must always stay dismissable, even in this state.
const unsupportedCancel = findAll(unsupportedView.tree, (node) => node.props?.['data-dsh-restart-cancel'] === '')[0]
assert.ok(unsupportedCancel, 'cancel must exist when the host cannot restart')
unsupportedCancel.props.onClick()
unsupportedView = await mount(Dialog, {})
assert.equal(findAll(unsupportedView.tree, (node) => node.props?.['data-dsh-restart-dialog'] === '').length, 0, 'cancel must close the dialog')
console.log('ok: confirm disabled and explained when the host reports unsupported')

// 5b. DR-1: 202 alreadyRequested (another tab or the previous click already
// started a restart). If the host then reports restarting=false while hostPid
// is unchanged (the helper exited quickly), the dialog must fail fast instead
// of waiting the full 120s reload timeout.
const reloadsBeforeAlready = reloads
statusValue = { ...statusValue, supported: true, mode: 'desktop', hostPid: 4242, restarting: true }
statusStatus = 200
restartStatus = 202
restartBody = { ok: true, value: { alreadyRequested: true, restarting: true } }
const footerForAlready = await mount(FooterAction, { wide: true })
const alreadyOpenButton = findAll(footerForAlready.tree, (node) => node.type === 'button')[0]
await alreadyOpenButton.props.onClick()
await tick()
let alreadyView = await mount(Dialog, {})
await tick()
const alreadyConfirm = findAll(alreadyView.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
assert.ok(alreadyConfirm, 'alreadyRequested case must start from the confirm step')
await alreadyConfirm.props.onClick()
await tick()
alreadyView = await mount(Dialog, {})
assert.match(treeText(alreadyView.tree), /正在等待新的进程/u, 'alreadyRequested enters the waiting phase')
statusValue = { ...statusValue, restarting: false }
await new Promise((resolve) => setTimeout(resolve, 1500))
alreadyView = await mount(Dialog, {})
const alreadyText = treeText(alreadyView.tree)
assert.match(alreadyText, /没有更换/u, 'an already-requested restart that is over without a new host must fail fast')
assert.doesNotMatch(alreadyText, /正在等待新的进程/u)
assert.equal(reloads, reloadsBeforeAlready, 'no reload happens when hostPid never changed')
console.log('ok: alreadyRequested exits fast when the host is no longer restarting')

// 5c. Busy work: the confirm step already warns; the first POST is refused with
// `restart/busy`, the dialog switches to an explicit "restart anyway" action,
// and only that second POST carries force:true.
{
  const resetView = await mount(Dialog, {})
  const resetCancel = findAll(resetView.tree, (node) => node.props?.['data-dsh-restart-cancel'] === '')[0]
  if (resetCancel) resetCancel.props.onClick()
  await tick()
  const busy = { available: true, active: true, tasks: 2, jobs: 1 }
  statusValue = { ...statusValue, supported: true, mode: 'desktop', hostPid: 4242, bootId: '4242-1000', restarting: false, busy }
  statusStatus = 200
  restartStatus = 409
  restartBody = { ok: false, error: { code: 'restart/busy', message: 'busy' }, busy, forceable: true }
  let footer = await mount(FooterAction, { wide: true })
  await findAll(footer.tree, (node) => node.type === 'button')[0].props.onClick()
  await tick()
  let view = await mount(Dialog, {})
  assert.match(treeText(view.tree), /2 个进行中的任务/u)
  assert.match(treeText(view.tree), /1 个后台作业/u)
  let primary = findAll(view.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
  assert.ok(primary)
  await primary.props.onClick()
  await tick()
  view = await mount(Dialog, {})
  assert.match(treeText(view.tree), /仍然重启/u)
  primary = findAll(view.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0]
  restartStatus = 202
  restartBody = {
    ok: true,
    value: { accepted: true, mode: 'desktop', helperPid: 99, logPath: '/tmp/x.log', restartId: 'r-forced' },
  }
  await primary.props.onClick()
  await tick()
  const forcedPost = requests.filter((entry) => entry.url === '/api/dsh-restart/restart').at(-1)
  assert.deepEqual(JSON.parse(forcedPost.options.body), {
    token: 'test-token-0123456789',
    force: true,
  })
  view = await mount(Dialog, {})
  assert.match(treeText(view.tree), /正在等待新的进程/u)
  const cancel = findAll(view.tree, (node) => node.props?.['data-dsh-restart-cancel'] === '')[0]
  cancel.props.onClick()
  console.log('ok: busy work warns first and needs an explicit forced confirmation')
}

// 5d. A failed helper receipt ends the wait as soon as the old host still
// answers with it, instead of leaving the user on "waiting" for two minutes.
{
  const previousReloads = reloads
  statusValue = { ...statusValue, supported: true, mode: 'desktop', hostPid: 4242, bootId: '4242-1000', restarting: false, busy: null }
  restartStatus = 202
  restartBody = {
    ok: true,
    value: { accepted: true, mode: 'desktop', helperPid: 99, logPath: '/tmp/x.log', restartId: 'r-fail' },
  }
  let footer = await mount(FooterAction, { wide: true })
  await findAll(footer.tree, (node) => node.type === 'button')[0].props.onClick()
  await tick()
  let view = await mount(Dialog, {})
  await findAll(view.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0].props.onClick()
  await tick()
  statusValue = {
    ...statusValue,
    restarting: false,
    lastRestart: {
      id: 'r-fail',
      state: 'failed',
      reason: 'relaunch-failed',
      logPath: '/tmp/dsh-fail.log',
      hostPid: 4242,
    },
  }
  await new Promise((resolve) => setTimeout(resolve, 1400))
  view = await mount(Dialog, {})
  const text = treeText(view.tree)
  assert.match(text, /未能拉起新的 DSH 实例/u)
  assert.match(text, /dsh-fail\.log/u)
  assert.equal(reloads, previousReloads, 'a failed receipt must not reload the page')
  await findAll(view.tree, (node) => node.props?.['data-dsh-restart-cancel'] === '')[0].props.onClick()
  console.log('ok: a failed restart receipt reports the reason and log immediately')
}

// 5e. bootId disambiguates a recycled pid: the same hostPid with a different
// process start time is still a new host instance and must trigger reload.
{
  const previousReloads = reloads
  statusValue = { ...statusValue, supported: true, mode: 'desktop', hostPid: 4242, bootId: '4242-1000', restarting: false, busy: null, lastRestart: null }
  restartStatus = 202
  restartBody = {
    ok: true,
    value: { accepted: true, mode: 'desktop', helperPid: 99, logPath: '/tmp/x.log', restartId: 'r-boot' },
  }
  let footer = await mount(FooterAction, { wide: true })
  await findAll(footer.tree, (node) => node.type === 'button')[0].props.onClick()
  await tick()
  let view = await mount(Dialog, {})
  await findAll(view.tree, (node) => node.props?.['data-dsh-restart-confirm'] === '')[0].props.onClick()
  await tick()
  statusValue = {
    ...statusValue,
    hostPid: 4242,
    bootId: '4242-2000',
    restarting: true,
    lastRestart: { id: 'r-boot', state: 'succeeded', durationMs: 8000, hostPid: 4242, logPath: '/tmp/x.log' },
  }
  await new Promise((resolve) => setTimeout(resolve, 1400))
  for (let round = 0; round < 20 && reloads === previousReloads; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.ok(reloads > previousReloads, 'a different bootId with the same pid must reload')
  const target = reloadTargets.at(-1)
  assert.equal(new URL(target).searchParams.get('dsh-restart-reload') !== null, true)
  const marker = JSON.parse(sessionStorageValues.get('dsh-restart/pending-reload'))
  assert.equal(marker.fromBootId, '4242-1000')
  view = await mount(Dialog, {})
  await findAll(view.tree, (node) => node.props?.['data-dsh-restart-cancel'] === '')[0].props.onClick()
  console.log('ok: a different bootId with a recycled pid triggers reload')
}

// 6. English locale.
localeSnapshot.active = 'en'
localeSnapshot.revision += 1
for (const fn of localeSubscribers) fn()
await tick()
footerInstance = await mount(FooterAction, { wide: false })
buttons = findAll(footerInstance.tree, (node) => node.type === 'button')
assert.equal(buttons.length, 1)
assert.match(buttons[0].props['aria-label'], /Restart DeepSeek Harness/u)
console.log('ok: en locale renders "Restart DSH"')

// 7. Post-reload receipt: a fresh client instance (simulating the new page after
// location.replace) consumes the one-time marker, probes status once, confirms
// the host actually changed and shows the last restart outcome as a dismissible
// notice. The marker carries no token and is removed before the request.
{
  const markerAt = Date.now()
  sessionStorageValues.set(
    'dsh-restart/pending-reload',
    JSON.stringify({ fromHostPid: 4242, fromBootId: '4242-1000', at: markerAt }),
  )
  statusValue = {
    ...statusValue,
    supported: true,
    hostPid: 5252,
    bootId: '5252-3000',
    restarting: false,
    busy: null,
    lastRestart: {
      id: 'r-boot',
      state: 'succeeded',
      hostPid: 4242,
      durationMs: 8000,
      logPath: '/tmp/x.log',
    },
  }
  statusStatus = 200
  const registrationsBefore = registrations.length
  const statusCallsBefore = requests.filter((entry) => entry.url === '/api/dsh-restart/status').length
  localeSnapshot.active = 'zh'
  localeSnapshot.revision += 1
  await import(new URL('../client.js?after-reload=1', import.meta.url).href)
  assert.ok(loaded, 'the second client module instance must load')
  const freshModule = loaded.factory((name) => {
    if (!(name in modules)) throw new Error(`unexpected require(${name})`)
    return modules[name]
  })
  freshModule.apply(ctx)
  assert.equal(sessionStorageValues.has('dsh-restart/pending-reload'), false, 'the marker is consumed once')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(
    requests.filter((entry) => entry.url === '/api/dsh-restart/status').length,
    statusCallsBefore + 1,
    'returning from a restart probes status exactly once for the receipt',
  )
  const freshOverlay = registrations
    .slice(registrationsBefore)
    .find((entry) => entry.descriptor.name === 'shell.overlay')
  assert.ok(freshOverlay, 'the fresh module registers its overlay')
  let view = await mount(freshOverlay.component, {})
  const text = treeText(view.tree)
  assert.match(text, /DSH 已重启完成，用时 8 秒/u)
  const notice = findAll(view.tree, (node) => node.props?.['data-dsh-restart-notice'] === 'ok')[0]
  assert.ok(notice, 'the success receipt renders as an ok notice')
  const close = findAll(view.tree, (node) => node.props?.['data-dsh-restart-notice-close'] === '')[0]
  assert.ok(close)
  close.props.onClick()
  await tick()
  view = await mount(freshOverlay.component, {})
  assert.equal(findAll(view.tree, (node) => node.props?.['data-dsh-restart-notice'] !== undefined).length, 0)
  console.log('ok: returning from a restart shows a dismissible success receipt notice')
}

assert.ok(requests.length > callsBefore)
console.log('\nALL CLIENT TESTS PASSED')
