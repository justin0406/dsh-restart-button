// Host-half tests for dsh-restart-button: routing, request trust, target
// detection and the helper task file. No process is restarted here (dryRun and
// the 409 path keep the helper out of the picture); the restart state machine
// itself is covered by restart.test.mjs and helper.test.mjs.
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert'

const plugin = await import(new URL('../index.js', import.meta.url).href)

const routes = []
const webServer = {
  getOrigin: () => 'http://127.0.0.1:53556',
  register: (route) => {
    routes.push(route)
    return () => {}
  },
}

const origin = 'http://127.0.0.1:53556'
// The host gate answer for the next request: undefined admits, 401/403 rejects.
let rejection
const connection = { requestRejection: () => rejection }
const ctx = {
  webServer,
  connection,
  logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
  effect: (fn) => fn(),
}

plugin.apply(ctx)
assert.deepEqual(plugin.inject, ['webServer', 'connection'])
assert.equal(routes.length, 2)
assert.deepEqual(
  routes.map((route) => `${route.kind} ${route.path}`),
  ['exact /api/dsh-restart/status', 'exact /api/dsh-restart/restart'],
)
assert.deepEqual(
  routes.map((route) => route.auth),
  ['required', 'required'],
  'routes must explicitly require DSH authentication instead of relying on the host default',
)
console.log('ok: bridge routes registered with explicit auth: required')

const byPath = (path) => routes.find((route) => route.path === path).handler

function makeReq({ method = 'GET', headers = {}, body = null, address = '127.0.0.1' }) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: '127.0.0.1:53556', ...headers }
  req.socket = { remoteAddress: address }
  req.destroy = () => {}
  req.resume = () => {}
  queueMicrotask(() => {
    if (body !== null) req.emit('data', Buffer.from(body, 'utf8'))
    req.emit('end')
  })
  return req
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      res.statusCode = status
      res.headers = headers
    },
    end(chunk) {
      if (typeof chunk === 'string') res.body += chunk
      else if (chunk !== undefined) res.body += Buffer.from(chunk).toString('utf8')
      res.done?.()
    },
  }
  res.json = () => JSON.parse(res.body)
  return res
}

async function call(path, requestOptions) {
  const res = makeRes()
  const pending = byPath(path)(makeReq(requestOptions), res)
  if (pending !== undefined) await pending
  for (let round = 0; round < 20 && res.statusCode === 0; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return res
}

async function callPeer(handler, requestOptions, peer) {
  const res = makeRes()
  const pending = handler(makeReq(requestOptions), res, peer)
  if (pending !== undefined) await pending
  for (let round = 0; round < 20 && res.statusCode === 0; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return res
}

// ---- detection ------------------------------------------------------------

function detect(options) {
  return plugin.detectTarget({
    env: {},
    argv: ['node', '/tmp/host.test.mjs'],
    pid: 4242,
    ppid: 4000,
    platform: 'darwin',
    execPath: '/usr/local/bin/node',
    ...options,
  })
}

const plain = detect()
assert.equal(plain.mode, undefined)
assert.equal(plain.diagnostics.reason, 'not-a-dsh-carrier')
console.log('ok: plain node process is not a restartable carrier')

const desktop = detect({
  env: { ELECTRON_RUN_AS_NODE: '1' },
  argv: [
    '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '--expose-internals',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
  ],
  execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
})
assert.equal(desktop.mode, 'desktop')
assert.equal(desktop.appPath, '/Applications/DeepSeek Harness.app')
assert.equal(desktop.mainBinary, '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness')
assert.equal(desktop.mainPid, 4000)
assert.equal(desktop.hostPid, 4242)
assert.equal(desktop.appId, 'com.deepseek.dsh', `expected bundle id from Info.plist, got ${desktop.appId}`)
console.log('ok: macOS desktop host detected:', desktop.appPath, desktop.appId)

const windowsDesktop = detect({
  env: { ELECTRON_RUN_AS_NODE: '1' },
  platform: 'win32',
  argv: [
    'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
    '--expose-internals',
    'C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js',
  ],
  execPath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
})
assert.equal(windowsDesktop.mode, 'desktop')
assert.equal(windowsDesktop.appPath, 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe')
assert.equal(windowsDesktop.mainPid, 4000)
console.log('ok: Windows desktop host detected:', windowsDesktop.appPath)

const cli = detect({
  argv: ['node', '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/cli.js', 'web', '--port', '3080'],
  execPath: '/usr/local/bin/node',
})
assert.equal(cli.mode, 'cli')
assert.deepEqual(cli.args, ['/opt/dsh/node_modules/@deepseek-ai/dsh/lib/cli.js', 'web', '--port', '3080'])
assert.equal(cli.cwd, process.cwd(), 'the CLI carrier records its working directory for the relaunch')
console.log('ok: dsh cli carrier detected')

// A path that merely contains "dsh" is not a carrier; only the package or a
// `dsh`-named executable counts.
for (const entry of [
  '/home/x/dsh-notes/main.js',
  '/home/x/notdsh/web.js',
  '/opt/work/dsh-helper/cli.js',
]) {
  const decoy = detect({ argv: ['node', entry], execPath: '/usr/local/bin/node' })
  assert.equal(decoy.mode, undefined, `${entry} must not be treated as a carrier`)
}
const namedBinary = detect({ argv: ['node', '/usr/local/bin/dsh', 'web'], execPath: '/usr/local/bin/node' })
assert.equal(namedBinary.mode, 'cli', 'a dsh-named executable is a carrier')
console.log('ok: CLI detection does not fire on paths that merely contain "dsh"')

const unsupported = detect({ platform: 'linux' })
assert.equal(unsupported.mode, undefined)
assert.equal(unsupported.diagnostics.reason, 'unsupported-platform')
console.log('ok: platforms other than macOS/Windows are refused')

const off = detect({ env: { DSH_RESTART_MODE: 'off' } })
assert.equal(off.mode, undefined)
assert.equal(off.diagnostics.reason, 'disabled-by-mode')
console.log('ok: DSH_RESTART_MODE=off disables the bridge')

assert.equal(plugin.isLoopbackAddress('127.0.0.1'), true)
assert.equal(plugin.isLoopbackAddress('::1'), true)
assert.equal(plugin.isLoopbackAddress('::ffff:127.0.0.1'), true)
assert.equal(plugin.isLoopbackAddress('10.0.0.7'), false)
console.log('ok: loopback address detection')

// ---- status route ---------------------------------------------------------

let res = await call('/api/dsh-restart/status', { method: 'GET' })
assert.equal(res.statusCode, 200)
let body = res.json()
assert.equal(body.ok, true)
assert.equal(body.value.supported, false, 'the test process is not a restartable carrier')
// The exact reason depends on the host running the tests: a plain node process
// on macOS/Windows is `not-a-dsh-carrier`, on Linux it is `unsupported-platform`.
// Both mean the same thing here — this process cannot restart itself.
assert.ok(
  ['not-a-dsh-carrier', 'unsupported-platform'].includes(body.value.reason),
  `unexpected reason: ${body.value.reason}`,
)
assert.ok(Array.isArray(body.value.inheritedNodeMode))
assert.equal(typeof body.value.delayMs, 'number')
assert.equal(typeof body.value.logDirectory, 'string')
assert.equal(typeof body.value.token, 'string', 'status must hand out the CSRF token')
assert.ok(body.value.token.length >= 16)
const token = body.value.token
console.log('ok: status reports the plain-node diagnostics and a token')

res = await call('/api/dsh-restart/status', { method: 'POST', body: '{}' })
assert.equal(res.statusCode, 200)
console.log('ok: status accepts POST too')

// ---- trust ----------------------------------------------------------------

res = await call('/api/dsh-restart/status', { method: 'GET', address: '192.168.1.20' })
assert.equal(res.statusCode, 403)
assert.equal(res.json().error.code, 'bridge/forbidden')
console.log('ok: non-loopback peer is rejected')

res = await call('/api/dsh-restart/status', { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } })
assert.equal(res.statusCode, 403)
console.log('ok: cross-site fetch is rejected')

res = await call('/api/dsh-restart/status', { method: 'GET', headers: { origin: 'https://evil.example' } })
assert.equal(res.statusCode, 403)
console.log('ok: foreign Origin is rejected')

res = await call('/api/dsh-restart/status', { method: 'GET', headers: { origin: 'dsh-app://app' } })
assert.equal(res.statusCode, 200)
console.log('ok: desktop app Origin (dsh-app://app) is trusted')

res = await call('/api/dsh-restart/status', { method: 'GET', headers: { origin } })
assert.equal(res.statusCode, 200)
console.log('ok: same-origin request is trusted')

res = await call('/api/dsh-restart/status', { method: 'GET', headers: { host: undefined } })
assert.equal(res.statusCode, 403, 'a missing Host header must be rejected, not skipped')
assert.equal(res.json().error.code, 'bridge/forbidden')
res = await call('/api/dsh-restart/status', { method: 'GET', headers: { host: '' } })
assert.equal(res.statusCode, 403, 'an empty Host header must be rejected')
console.log('ok: missing or empty Host header is rejected')

res = await call('/api/dsh-restart/status', { method: 'GET', headers: { origin: 'null' } })
assert.equal(res.statusCode, 403, 'Origin: null (opaque origin) must be rejected')
console.log('ok: opaque Origin: null is rejected')

// The host's own gate runs first: whatever DSH would refuse never reaches the
// bridge, even when the caller is loopback and carries no Origin at all.
rejection = 401
res = await call('/api/dsh-restart/status', { method: 'GET' })
assert.equal(res.statusCode, 401)
assert.equal(res.json().error.code, 'bridge/unauthorized')

rejection = 403
res = await call('/api/dsh-restart/status', { method: 'GET', headers: { origin } })
assert.equal(res.statusCode, 403)
assert.equal(res.json().error.code, 'bridge/unauthorized')

rejection = undefined
res = await call('/api/dsh-restart/status', { method: 'GET', headers: { origin } })
assert.equal(res.statusCode, 200)
console.log('ok: the DSH connection gate fronts both routes')

// A missing or throwing connection service fails closed instead of opening up.
assert.equal(plugin.requestRejection(undefined, { headers: {} }), 403)
assert.equal(plugin.requestRejection(null, { headers: {} }), 403)
assert.equal(plugin.requestRejection({}, { headers: {} }), 403)
assert.equal(plugin.requestRejection({ requestRejection: () => { throw new Error('boom') } }, { headers: {} }), 403)
assert.equal(plugin.requestRejection({ requestRejection: () => undefined }, { headers: {} }), undefined)
assert.equal(plugin.requestRejection({ requestRejection: () => 'nope' }, { headers: {} }), 403)
console.log('ok: the gate fails closed when the connection service is unusable')

// DSH 0.3 replaced `connection.requestRejection(req)` with
// `connection.admit(request)` answering `{ peer }` or `{ rejection }`.
assert.equal(plugin.requestRejection({ admit: () => ({ peer: { id: 'p1' } }) }, { headers: {} }), undefined)
assert.equal(plugin.requestRejection({ admit: () => ({ rejection: 401 }) }, { headers: {} }), 401)
assert.equal(plugin.requestRejection({ admit: () => ({ rejection: 503 }) }, { headers: {} }), 503)
assert.equal(plugin.requestRejection({ admit: () => { throw new Error('boom') } }, { headers: {} }), 403)
assert.equal(plugin.requestRejection({ admit: () => undefined }, { headers: {} }), 403)
assert.equal(plugin.requestRejection({ admit: () => null }, { headers: {} }), 403)
assert.equal(plugin.requestRejection({ admit: () => ({ rejection: 'nope' }) }, { headers: {} }), 403)
// A host exposing both is driven through the current API.
assert.equal(
  plugin.requestRejection({ admit: () => ({ peer: {} }), requestRejection: () => 401 }, { headers: {} }),
  undefined,
)
// `admit` receives the DSH 0.3 ConnectionTrustRequest shape: headers, method,
// url, transport, signal, socket. (DSH 0.4 recheck still pending.)
let seen
plugin.requestRejection(
  { admit: (request) => { seen = request; return { peer: {} } } },
  { method: 'POST', url: '/api/dsh-restart/restart', headers: { host: '127.0.0.1:53556', origin }, socket: { destroyed: false } },
)
assert.equal(seen.signal instanceof AbortSignal, true, 'signal must be an AbortSignal')
assert.equal(seen.signal.aborted, false)
assert.deepEqual({ ...seen, signal: undefined }, {
  headers: { host: '127.0.0.1:53556', origin },
  method: 'POST',
  url: 'http://127.0.0.1:53556/api/dsh-restart/restart',
  transport: 'http',
  signal: undefined,
  socket: { destroyed: false },
})
// A malformed Host must not throw out of trustRequest; url falls back to the raw string.
let malformedSeen
assert.equal(
  plugin.requestRejection(
    { admit: (request) => { malformedSeen = request; return { peer: {} } } },
    { method: 'GET', url: '/api/dsh-restart/status', headers: { host: 'bad host' } },
  ),
  undefined,
)
assert.equal(malformedSeen.url, '/api/dsh-restart/status')
assert.equal(malformedSeen.transport, 'http')
assert.equal(malformedSeen.signal instanceof AbortSignal, true)
assert.equal(malformedSeen.signal.aborted, false)
assert.equal(malformedSeen.socket, undefined)
// The 0.2 fallback still receives the original request untouched.
const rawRequest = { method: 'GET', url: '/api/dsh-restart/status', headers: { host: '127.0.0.1:53556' } }
let oldSeen
assert.equal(
  plugin.requestRejection({ requestRejection: (request) => { oldSeen = request; return 401 } }, rawRequest),
  401,
)
assert.equal(oldSeen, rawRequest)
console.log('ok: the gate understands the DSH 0.3 connection.admit shape and keeps the 0.2 fallback')

// The routes themselves must be fronted by an admit-shaped service too.
let admission = { peer: { id: 'p1' } }
const admitRoutes = []
plugin.apply({
  webServer: {
    getOrigin: () => origin,
    register: (route) => {
      admitRoutes.push(route)
      return () => {}
    },
  },
  connection: { admit: () => admission },
  logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
  effect: (fn) => fn(),
})
const admitStatus = admitRoutes.find((route) => route.path === '/api/dsh-restart/status').handler
async function callAdmit() {
  const admitted = makeRes()
  const pending = admitStatus(makeReq({ method: 'GET', headers: { origin } }), admitted)
  if (pending !== undefined) await pending
  for (let round = 0; round < 20 && admitted.statusCode === 0; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return admitted
}
res = await callAdmit()
assert.equal(res.statusCode, 200, 'an admitted peer reaches the bridge')
admission = { rejection: 401 }
res = await callAdmit()
assert.equal(res.statusCode, 401)
assert.equal(res.json().error.code, 'bridge/unauthorized')
admission = { peer: { id: 'p1' } }
console.log('ok: bridge routes are fronted by connection.admit')

// DSH 0.3 authorizes WebServer routes itself (routes default to `auth:
// 'required'`) and hands the admitted Peer to the handler. That admission is the
// gate, so an admitted Peer must not be re-decided by a rebuilt request.
const peerRoutes = []
plugin.apply({
  webServer: {
    getOrigin: () => origin,
    register: (route) => {
      peerRoutes.push(route)
      return () => {}
    },
  },
  connection: { admit: () => { throw new Error('the connection gate must not be consulted again') } },
  logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
  effect: (fn) => fn(),
})
const peerStatus = peerRoutes.find((route) => route.path === '/api/dsh-restart/status').handler
async function callWithPeer(requestOptions) {
  const admitted = makeRes()
  const pending = peerStatus(makeReq(requestOptions), admitted, { id: 'p1' })
  if (pending !== undefined) await pending
  for (let round = 0; round < 20 && admitted.statusCode === 0; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return admitted
}
res = await callWithPeer({ method: 'GET', headers: { origin } })
assert.equal(res.statusCode, 200, 'a Peer admitted by the webserver reaches the bridge')
// The plugin's own fence still applies to an admitted Peer.
res = await callWithPeer({ method: 'GET', address: '192.168.1.20' })
assert.equal(res.statusCode, 403)
assert.equal(res.json().error.code, 'bridge/forbidden')
console.log('ok: an admitted Peer is the gate; the loopback fence still applies')

// `peer == null` (undefined OR null) means "no Peer": both must fall through to
// the explicit connection gate. A null Peer must never read as admitted.
rejection = 401
res = await callPeer(byPath('/api/dsh-restart/status'), { method: 'GET', headers: { origin } }, null)
assert.equal(res.statusCode, 401, 'a null Peer must consult the connection gate')
assert.equal(res.json().error.code, 'bridge/unauthorized')
rejection = undefined
res = await callPeer(byPath('/api/dsh-restart/status'), { method: 'GET', headers: { origin } }, null)
assert.equal(res.statusCode, 200, 'a null Peer admitted by the connection gate is accepted')
console.log('ok: null Peer is treated like an absent Peer and re-checked by the connection gate')

// ---- restart route --------------------------------------------------------

res = await call('/api/dsh-restart/restart', { method: 'GET' })
assert.equal(res.statusCode, 405)
assert.equal(res.json().error.code, 'bridge/method-not-allowed')
console.log('ok: GET restart is method-not-allowed')

res = await call('/api/dsh-restart/restart', { method: 'POST', body: '{not json' })
assert.equal(res.statusCode, 400)
assert.equal(res.json().error.code, 'bridge/invalid-body')
console.log('ok: malformed JSON body is rejected')

// A body over the 16 KiB cap is refused, and the 413 must actually reach the
// client (the reader used to destroy the socket before answering).
res = await call('/api/dsh-restart/restart', { method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(20_000) }) })
assert.equal(res.statusCode, 413, `oversized body must answer 413, got ${res.statusCode}: ${res.body}`)
assert.equal(res.json().error.code, 'bridge/body-too-large')
console.log('ok: oversized body answers 413 instead of dropping the connection')

// The token is mandatory: without it the restart never reaches the target check.
res = await call('/api/dsh-restart/restart', { method: 'POST', body: '{}' })
assert.equal(res.statusCode, 403)
assert.equal(res.json().error.code, 'bridge/bad-token')
console.log('ok: restart without the status token is refused')

res = await call('/api/dsh-restart/restart', { method: 'POST', body: JSON.stringify({ token: 'wrong' }) })
assert.equal(res.statusCode, 403)
assert.equal(res.json().error.code, 'bridge/bad-token')
console.log('ok: restart with a forged token is refused')

res = await call('/api/dsh-restart/restart', { method: 'POST', body: JSON.stringify({ token }) })
assert.equal(res.statusCode, 409)
assert.equal(res.json().error.code, 'restart/unsupported')
assert.ok(res.json().diagnostics, 'unsupported must carry diagnostics')
console.log('ok: restart refuses a non-carrier with diagnostics')

// ---- helper task file -----------------------------------------------------

const plan = plugin.buildTargetFile(
  {
    mode: 'desktop',
    hostPid: 4242,
    mainPid: 4000,
    appPath: '/Applications/DeepSeek Harness.app',
    appId: 'com.deepseek.dsh',
    mainBinary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    args: [],
  },
  { logPath: '/tmp/dsh-restart/restart-1.log', delayMs: 900, dryRun: true },
)
assert.deepEqual(plan, {
  mode: 'desktop',
  hostPid: 4242,
  mainPid: 4000,
  appPath: '/Applications/DeepSeek Harness.app',
  appId: 'com.deepseek.dsh',
  mainBinary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  args: [],
  execArgv: [],
  cwd: null,
  logPath: '/tmp/dsh-restart/restart-1.log',
  delayMs: 900,
  dryRun: true,
})
// CLI targets must carry the carrier's node flags, or the relaunch is not the
// same command.
const cliPlan = plugin.buildTargetFile(
  {
    mode: 'cli',
    hostPid: 4242,
    mainPid: null,
    appPath: process.execPath,
    args: ['/somewhere/dsh/lib/cli.js', 'web'],
    execArgv: ['--expose-internals'],
    cwd: '/tmp',
  },
  { logPath: '/tmp/dsh-restart/restart-2.log', delayMs: 900, dryRun: true },
)
assert.deepEqual(cliPlan.execArgv, ['--expose-internals'])
assert.deepEqual(
  plugin.buildTargetFile({ mode: 'cli', hostPid: 1, appPath: 'node', args: [] }, { logPath: 'x', delayMs: 1, dryRun: true }).execArgv,
  [],
  'a target without execArgv defaults to an empty list, never undefined',
)
assert.deepEqual(plugin.nodeModeVariables({ ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--x' }), [
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
])
console.log('ok: helper task file shape and node-mode diagnostics')

// `0.0.0.0` is "unspecified", not loopback: the Host header check must refuse
// it exactly like the peer check does.
assert.equal(plugin.isTrustedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '0.0.0.0:53556' } }, webServer), false)
assert.equal(plugin.isTrustedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '[::1]:53556' } }, webServer), true)
assert.equal(plugin.isTrustedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }, webServer), false)
assert.equal(
  plugin.isTrustedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:53556', origin: 'null' } }, webServer),
  false,
)
console.log('ok: loopback host checks accept real loopback only')

// ---- Info.plist memoization (DR-8) ----------------------------------------
{
  const bundle = mkdtempSync(join(tmpdir(), 'dsh-restart-plist-'))
  try {
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    const plistPath = join(bundle, 'Contents', 'Info.plist')
    const plistText = (id) =>
      `<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`
    writeFileSync(plistPath, plistText('com.example.one'))
    // 这段模拟的是 darwin 目标：macOS 路径分隔符恒为 `/`。在 Windows runner 上
    // join() 会产出反斜杠，导致 stripContentsMacOS 匹配不到 app bundle 而假失败。
    const execPath = `${bundle.replace(/\\/g, '/')}/Contents/MacOS/DeepSeek Harness`
    const options = {
      env: { ELECTRON_RUN_AS_NODE: '1' },
      argv: [execPath, '/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'],
      pid: 4242,
      ppid: 4000,
      platform: 'darwin',
      execPath,
    }
    const first = plugin.detectTarget(options)
    assert.equal(first.appId, 'com.example.one')
    assert.equal(plugin.detectTarget(options).appId, 'com.example.one', 'unchanged Info.plist is served from cache')
    writeFileSync(plistPath, plistText('com.example.two-changed-size'))
    assert.equal(
      plugin.detectTarget(options).appId,
      'com.example.two-changed-size',
      'changing Info.plist must invalidate the cache',
    )
    rmSync(plistPath)
    assert.equal(plugin.detectTarget(options).appId, 'com.deepseek.dsh', 'missing Info.plist falls back to the default')
    console.log('ok: Info.plist lookups are memoized and invalidated on file changes')
  } finally {
    rmSync(bundle, { recursive: true, force: true })
  }
}

// ---- restart guard ----------------------------------------------------------
// 旧实现是固定 90s 定时器，短于 helper 最坏路径（QUIT_WAIT 90s + 多轮启动确认），
// helper 仍在收尾时就会放行第二次点击。新实现：到期先探测 helperPid 存活，
// 存活则续期； HELPER_MAX_GUARD_MS 只兜底 helper 僵死。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

{
  const state = { restarting: true, guardTimer: undefined }
  let alive = true
  plugin.armRestartGuard(state, 424242, { tickMs: 10, maxGuardMs: 200, isAlive: () => alive })
  await sleep(60)
  assert.equal(state.restarting, true, 'a live helper must keep the guard held past the old fixed-90s semantics')
  alive = false
  await sleep(40)
  assert.equal(state.restarting, false, 'the guard must release once the helper exits')
  clearTimeout(state.guardTimer)
  console.log('ok: guard renews while the helper is alive and releases after exit')
}

{
  const state = { restarting: true, guardTimer: undefined }
  plugin.armRestartGuard(state, 424242, { tickMs: 10, maxGuardMs: 60, isAlive: () => true })
  await sleep(120)
  assert.equal(state.restarting, false, 'a wedged helper must not hold the guard forever (hard cap)')
  clearTimeout(state.guardTimer)
  console.log('ok: guard hard cap releases even when the helper never exits')
}

{
  // DR-1: with default knobs the first probe must happen after ~250ms, not 15s,
  // so a helper that already exited frees the slot promptly.
  const state = { restarting: true, guardTimer: undefined }
  plugin.armRestartGuard(state, 424242, { isAlive: () => false })
  await sleep(80)
  assert.equal(state.restarting, true, 'the first probe keeps a short 250ms grace period')
  await sleep(400)
  assert.equal(state.restarting, false, 'an exited helper must release the guard on the first short tick, not after 15s')
  clearTimeout(state.guardTimer)
  console.log('ok: guard first tick is short (~250ms) and releases an exited helper promptly')
}

{
  // The probe interval grows exponentially while the helper stays alive, capped at tickMs.
  const state = { restarting: true, guardTimer: undefined }
  let probes = 0
  plugin.armRestartGuard(state, 424242, {
    tickMs: 20,
    firstTickMs: 5,
    maxGuardMs: 500,
    isAlive: () => {
      probes += 1
      return true
    },
  })
  await sleep(120)
  assert.ok(probes >= 3 && probes <= 8, `expected backed-off probes capped at tickMs, got ${probes}`)
  assert.equal(state.restarting, true)
  clearTimeout(state.guardTimer)
  console.log('ok: guard probe interval backs off and stays capped')
}

// ---- DR-9 / DR-10: body errors, body timeout, concurrent restart ----------

function makeCustomReq({ method = 'POST', headers = {}, address = '127.0.0.1' } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: '127.0.0.1:53556', ...headers }
  req.socket = { remoteAddress: address }
  req.destroy = () => {}
  req.resume = () => {}
  return req
}

{
  // readJsonBody propagates a raw stream error unchanged (no classification lies).
  const req = makeCustomReq()
  const pending = plugin.readJsonBody(req, 1000)
  req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  await assert.rejects(pending, /socket hang up/u)
  console.log('ok: readJsonBody propagates stream errors unchanged')
}
{
  // A body that never finishes is rejected with body-timeout on its own timer.
  const req = makeCustomReq()
  const started = Date.now()
  await assert.rejects(plugin.readJsonBody(req, 20), /body-timeout/u)
  assert.ok(Date.now() - started < 1000, 'body timeout fires without waiting for the default 10s')
  console.log('ok: readJsonBody rejects a stalled body with body-timeout')
}
{
  // Route-level: stream error -> 500 bridge/failed, never 403 bad-token.
  const req = makeCustomReq({ headers: { origin } })
  const res = makeRes()
  const pending = byPath('/api/dsh-restart/restart')(req, res, { id: 'p1' })
  req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  await pending
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().error.code, 'bridge/failed', 'stream errors must not be reported as bad-token')
  console.log('ok: request stream error answers 500 bridge/failed instead of 403 bad-token')
}
{
  // Route-level: a stalled body answers 408 bridge/body-timeout (short timeout injected).
  const timeoutRoutes = []
  plugin.apply(
    {
      webServer: {
        getOrigin: () => origin,
        register: (route) => {
          timeoutRoutes.push(route)
          return () => {}
        },
      },
      connection: { requestRejection: () => undefined },
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      effect: (fn) => fn(),
    },
    undefined,
    { bodyTimeoutMs: 25 },
  )
  const restartTimeout = timeoutRoutes.find((route) => route.path === '/api/dsh-restart/restart').handler
  const stalled = makeCustomReq({ headers: { origin } })
  const stalledRes = makeRes()
  await restartTimeout(stalled, stalledRes, { id: 'p1' })
  assert.equal(stalledRes.statusCode, 408)
  assert.equal(stalledRes.json().error.code, 'bridge/body-timeout')
  console.log('ok: stalled request body answers 408 bridge/body-timeout (not 403 bad-token)')
}
{
  // Two concurrent POST /restart calls: the first claims the slot, the second
  // gets alreadyRequested, and the helper is spawned exactly once.
  const restartRoutes = []
  const target = {
    mode: 'desktop',
    platform: 'darwin',
    appPath: '/Applications/DeepSeek Harness.app',
    appId: 'com.deepseek.dsh',
    mainBinary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    mainPid: 4000,
    hostPid: 4242,
    launchEnvironment: 'minimal (LaunchServices, clean env)',
    diagnostics: { platform: 'darwin', reason: null },
  }
  let disposeBridge
  let spawnCalls = 0
  const spawnedTargets = []
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-restart-host-concurrent-'))
  plugin.apply(
    {
      webServer: {
        getOrigin: () => origin,
        register: (route) => {
          restartRoutes.push(route)
          return () => {}
        },
      },
      connection: { requestRejection: () => undefined },
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      effect: (fn) => {
        disposeBridge = fn()
        return disposeBridge
      },
    },
    undefined,
    {
      detectTarget: () => target,
      helperDirectory: scratch,
      profileDir: scratch,
      spawnHelper: async (scriptPath, targetPath) => {
        spawnCalls += 1
        spawnedTargets.push(targetPath)
        await new Promise((resolve) => setTimeout(resolve, 30))
        return { pid: 999999, started: true }
      },
    },
  )
  const statusHandler = restartRoutes.find((route) => route.path === '/api/dsh-restart/status').handler
  const restartHandler = restartRoutes.find((route) => route.path === '/api/dsh-restart/restart').handler
  const statusRes = await callPeer(statusHandler, { method: 'GET', headers: { origin } }, { id: 'p1' })
  const statusToken = statusRes.json().value.token
  const post = () =>
    callPeer(
      restartHandler,
      { method: 'POST', headers: { origin }, body: JSON.stringify({ token: statusToken }) },
      { id: 'p1' },
    )
  const [r1, r2] = await Promise.all([post(), post()])
  assert.equal(r1.statusCode, 202)
  assert.equal(r2.statusCode, 202)
  const bodies = [r1.json(), r2.json()]
  const accepted = bodies.filter((body) => body.value?.accepted === true)
  const already = bodies.filter((body) => body.value?.alreadyRequested === true)
  assert.equal(accepted.length, 1, 'exactly one concurrent POST claims the restart slot')
  assert.equal(already.length, 1, 'the second concurrent POST answers alreadyRequested')
  assert.equal(accepted[0].value.helperPid, 999999)
  assert.equal(spawnCalls, 1, 'the helper is spawned only once for two concurrent clicks')
  for (const targetPath of spawnedTargets) {
    try {
      rmSync(targetPath, { force: true })
    } catch {}
  }
  if (typeof disposeBridge === 'function') disposeBridge()
  rmSync(scratch, { recursive: true, force: true })
  console.log('ok: concurrent POST /restart yields one accepted and one alreadyRequested')
}

/* ------------------------------------------------------------- preflight */

{
  const agents = [
    { id: 'a1', status: 'running', inbox: {} },
    { id: 'a2', status: 'idle', inbox: { nextTurn: [1], nextStep: [] } },
    { id: 'a3', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
  ]
  const jobsByCaller = new Map([
    [undefined, [{ id: 'j0', status: 'completed' }, { id: 'j1', status: 'running' }]],
    ['a1', [{ id: 'j1', status: 'running' }, { id: 'j2', status: 'stopping' }]],
    ['a2', [{ id: 'j3', status: 'completed' }]],
    ['a3', [{ id: 'j4', status: 'running' }]],
  ])
  const get = (key) =>
    key === 'agents' ? { list: () => agents } : key === 'jobs' ? { list: (caller) => jobsByCaller.get(caller) ?? [] } : undefined
  assert.deepEqual(plugin.inspectActiveWork({ get }), { available: true, active: true, tasks: 2, jobs: 3 })
  // Services absent or a probe throwing must never lock the restart button.
  assert.deepEqual(plugin.inspectActiveWork({ get: () => undefined }), {
    available: false,
    active: false,
    tasks: 0,
    jobs: 0,
  })
  assert.deepEqual(
    plugin.inspectActiveWork({
      get: () => {
        throw new Error('service unavailable')
      },
    }),
    { available: false, active: false, tasks: 0, jobs: 0 },
  )
  console.log('ok: active work counts running agents and background jobs, deduplicated and fail-open')
}

{
  assert.equal(
    plugin.resolveProfileDir({ get: () => ({ dir: '/ctx/profile' }) }, { env: {}, argv: ['node', 'x'] }),
    '/ctx/profile',
  )
  assert.equal(
    plugin.resolveProfileDir({}, { env: { DSH_PROFILE_DIR: '/env/profile' }, argv: ['node', 'x'] }),
    '/env/profile',
  )
  assert.equal(
    plugin.resolveProfileDir(
      {},
      {
        env: {},
        argv: ['node', '/Applications/DSH.app/Contents/Resources/app.asar/dsh', '/Users/a/.dsh/profiles/desktop', '/runtime'],
      },
    ),
    '/Users/a/.dsh/profiles/desktop',
  )
  assert.equal(
    plugin.resolveProfileDir({}, { env: { HOME: '/home/a' }, argv: ['node', 'x'] }),
    join('/home/a', '.dsh', 'profiles', 'desktop'),
  )
  assert.equal(
    plugin.resolveProfileDir({}, { env: { HOME: '/home/a' }, argv: ['node', '/bin/dsh', 'web'] }),
    join('/home/a', '.dsh', 'profiles', 'web'),
  )
  assert.equal(
    plugin.resolveProfileDir({}, { env: { HOME: '/home/a' }, argv: ['node', '/bin/dsh', '--profile=work', 'web'] }),
    join('/home/a', '.dsh', 'profiles', 'work'),
  )
  assert.notEqual(
    plugin.receiptPathFor('/tmp/dsh-restart', '/profiles/desktop'),
    plugin.receiptPathFor('/tmp/dsh-restart', '/profiles/web'),
    'receipts from different profiles must not overwrite each other',
  )
  console.log('ok: profile directory resolves from context, env, argv and home fallback')
}

{
  const profile = mkdtempSync(join(tmpdir(), 'dsh-restart-lock-test-'))
  try {
    const manager = join(profile, '.plugin-manager')
    const runPath = join(manager, 'run.json')
    assert.deepEqual(plugin.inspectInstallLock(profile), { locked: false }, 'no run.json means no lock')
    mkdirSync(manager, { recursive: true })
    writeFileSync(runPath, JSON.stringify({ pid: 424242 }))
    assert.deepEqual(
      plugin.inspectInstallLock(profile, { isAlive: (pid) => pid === 424242 }),
      { locked: true, pid: 424242 },
    )
    assert.deepEqual(plugin.inspectInstallLock(profile, { isAlive: () => false }), { locked: false })
    writeFileSync(runPath, 'not json')
    assert.deepEqual(plugin.inspectInstallLock(profile), { locked: false, unreadable: true })
    writeFileSync(runPath, JSON.stringify({ pid: 'nope' }))
    assert.deepEqual(plugin.inspectInstallLock(profile), { locked: false, unreadable: true })
    console.log('ok: plugin-manager run.json lock blocks only while its pid is alive')
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
}

{
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-restart-host-preflight-'))
  const helperDir = join(scratch, 'helper')
  const profileDir = join(scratch, 'profile')
  mkdirSync(profileDir, { recursive: true })
  const preflightRoutes = []
  const target = {
    mode: 'desktop',
    platform: 'darwin',
    appPath: '/Applications/DeepSeekRuntime.app',
    appId: 'com.deepseek.dsh',
    mainBinary: '/Applications/DeepSeekRuntime.app/Contents/MacOS/DeepSeekRuntime',
    mainPid: 4000,
    hostPid: 4242,
    launchEnvironment: 'minimal (LaunchServices, clean env)',
    diagnostics: { platform: 'darwin', reason: null },
  }
  const active = { available: true, active: true, tasks: 2, jobs: 1 }
  let spawnCalls = 0
  let capturedTarget
  let disposeBridge
  try {
    plugin.apply(
      {
        webServer: {
          getOrigin: () => origin,
          register: (route) => {
            preflightRoutes.push(route)
            return () => {}
          },
        },
        connection: { requestRejection: () => undefined },
        logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
        effect: (fn) => {
          disposeBridge = fn()
          return disposeBridge
        },
      },
      undefined,
      {
        detectTarget: () => target,
        helperDirectory: helperDir,
        profileDir,
        inspectActiveWork: () => active,
        spawnHelper: async (scriptPath, targetPath) => {
          spawnCalls += 1
          capturedTarget = targetPath
          return { pid: 999999, started: true }
        },
      },
    )
    const statusHandler = preflightRoutes.find((route) => route.path === '/api/dsh-restart/status').handler
    const restartHandler = preflightRoutes.find((route) => route.path === '/api/dsh-restart/restart').handler
    const statusRes = await callPeer(statusHandler, { method: 'GET', headers: { origin } }, { id: 'p1' })
    assert.equal(statusRes.statusCode, 200)
    const initial = statusRes.json().value
    assert.match(initial.bootId, new RegExp(`^${process.pid}-\\d+$`, 'u'))
    assert.deepEqual(initial.busy, active)
    assert.deepEqual(initial.installLock, { locked: false })
    assert.equal(initial.lastRestart, null)

    const token = initial.token
    const blocked = await callPeer(
      restartHandler,
      { method: 'POST', headers: { origin }, body: JSON.stringify({ token }) },
      { id: 'p1' },
    )
    assert.equal(blocked.statusCode, 409)
    assert.equal(blocked.json().error.code, 'restart/busy')
    assert.deepEqual(blocked.json().busy, active)
    assert.equal(blocked.json().forceable, true)
    assert.equal(spawnCalls, 0, 'busy work blocks the restart until the user explicitly forces it')

    const forced = await callPeer(
      restartHandler,
      { method: 'POST', headers: { origin }, body: JSON.stringify({ token, force: true }) },
      { id: 'p1' },
    )
    assert.equal(forced.statusCode, 202)
    const accepted = forced.json().value
    assert.equal(accepted.accepted, true)
    assert.equal(typeof accepted.restartId, 'string')
    assert.equal(spawnCalls, 1)
    const targetFile = JSON.parse(readFileSync(capturedTarget, 'utf8'))
    assert.equal(targetFile.restartId, accepted.restartId)
    assert.equal(targetFile.receiptPath, plugin.receiptPathFor(helperDir, profileDir))
    assert.match(targetFile.receiptPath, /last-restart-[0-9a-f]{12}\.json$/u)
    const receipt = JSON.parse(readFileSync(targetFile.receiptPath, 'utf8'))
    assert.equal(receipt.id, accepted.restartId)
    assert.equal(receipt.state, 'requested')
    assert.equal(receipt.hostPid, 4242)
    assert.equal(typeof receipt.requestedAtMs, 'number')
    const nextStatus = await callPeer(statusHandler, { method: 'GET', headers: { origin } }, { id: 'p1' })
    assert.equal(nextStatus.json().value.lastRestart.id, accepted.restartId)
    console.log('ok: busy work needs explicit force; accepted restart writes a requested receipt')
  } finally {
    if (typeof disposeBridge === 'function') disposeBridge()
    rmSync(scratch, { recursive: true, force: true })
  }
}

{
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-restart-host-lock-'))
  const helperDir = join(scratch, 'helper')
  const profileDir = join(scratch, 'profile')
  mkdirSync(join(profileDir, '.plugin-manager'), { recursive: true })
  writeFileSync(join(profileDir, '.plugin-manager', 'run.json'), JSON.stringify({ pid: process.pid }))
  const routesLock = []
  let spawnCalls = 0
  let disposeBridge
  try {
    plugin.apply(
      {
        webServer: {
          getOrigin: () => origin,
          register: (route) => {
            routesLock.push(route)
            return () => {}
          },
        },
        connection: { requestRejection: () => undefined },
        logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
        effect: (fn) => {
          disposeBridge = fn()
          return disposeBridge
        },
      },
      undefined,
      {
        detectTarget: () => ({
          mode: 'desktop',
          platform: 'darwin',
          appPath: '/Applications/DeepSeekRuntime.app',
          appId: 'com.deepseek.dsh',
          mainBinary: '/Applications/DeepSeekRuntime.app/Contents/MacOS/DeepSeekRuntime',
          mainPid: 4000,
          hostPid: 4242,
          diagnostics: { platform: 'darwin', reason: null },
        }),
        helperDirectory: helperDir,
        profileDir,
        inspectActiveWork: () => ({ available: true, active: false, tasks: 0, jobs: 0 }),
        spawnHelper: async () => {
          spawnCalls += 1
          return { pid: 999999, started: true }
        },
      },
    )
    const statusHandler = routesLock.find((route) => route.path === '/api/dsh-restart/status').handler
    const restartHandler = routesLock.find((route) => route.path === '/api/dsh-restart/restart').handler
    const statusRes = await callPeer(statusHandler, { method: 'GET', headers: { origin } }, { id: 'p1' })
    const value = statusRes.json().value
    assert.deepEqual(value.installLock, { locked: true, pid: process.pid })
    const locked = await callPeer(
      restartHandler,
      {
        method: 'POST',
        headers: { origin },
        body: JSON.stringify({ token: value.token, force: true }),
      },
      { id: 'p1' },
    )
    assert.equal(locked.statusCode, 409, 'force must not override a live plugin installation lock')
    assert.equal(locked.json().error.code, 'restart/installation-in-progress')
    assert.equal(spawnCalls, 0)
    console.log('ok: a live plugin-manager lock blocks restart even when forced')
  } finally {
    if (typeof disposeBridge === 'function') disposeBridge()
    rmSync(scratch, { recursive: true, force: true })
  }
}

console.log('\nALL HOST TESTS PASSED')
