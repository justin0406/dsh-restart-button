/**
 * DSH restart — host half.
 *
 * Serves `/api/dsh-restart/status` and `/api/dsh-restart/restart`, decides which
 * kind of DSH is running (the desktop app, or `dsh web` under Node), and hands
 * the actual restart over to a detached helper process (`restart.mjs`) so that
 * the process tree being replaced cannot kill its own replacement.
 *
 * Why a helper process at all
 * ---------------------------
 * In the desktop app this module runs inside the Electron *Host* child of the
 * application. Killing it makes the Electron main process show its "Host
 * crashed" recovery dialog, so a restart has to be: quit the whole app through
 * its normal quit flow, wait until it is really gone, then launch it again.
 * Steps 2 and 3 must be performed by a process that outlives the app.
 *
 * The relaunch must not inherit this process's environment either: the Host runs
 * with `ELECTRON_RUN_AS_NODE=1`, and macOS LaunchServices passes the caller's
 * environment to the app it starts — a plain `open -a` therefore relaunched DSH
 * in Node mode, where it exited within ~100ms without opening a window.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir, platform as osPlatform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['webServer', 'connection']

const PLUGIN_NAME = 'dsh-restart-button'
const ROUTE_PREFIX = '/api/dsh-restart'
const DEFAULT_APP_ID = 'com.deepseek.dsh'
const MIN_DELAY_MS = 200
const MAX_DELAY_MS = 10_000
const MAX_BODY_BYTES = 16 * 1024
/** A request that stops sending its body must not pin the route forever. */
const BODY_READ_TIMEOUT_MS = 10_000
// The helper only needs to write its first log line, but on Windows an
// Electron-as-node cold start (plus antivirus scanning the binary) can take a
// couple of seconds; 1.2s made slow machines fail every restart with a false
// `restart/helper-exited`. 3s only bounds the failure path — a healthy helper
// returns as soon as its log appears.
const HELPER_START_TIMEOUT_MS = 3_000
/** Helper logs and orphaned task files older than this are swept on startup. */
const TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000

// Helper 的时间常量以 restart.mjs 为唯一来源（DEFAULT_DELAY_MS 等在两侧都要用，
// 各自定义一份迟早漂移）。静态导入是安全的：restart.mjs 顶层有 isDirectRun()
// 守卫，被导入时只定义函数、不会执行主流程。
import {
  CONFIRM_MS,
  DEFAULT_DELAY_MS,
  LAUNCH_TRIES,
  LAUNCH_WAIT_MS,
  PAUSE_MS,
  QUIT_WAIT_MS,
  SETTLE_MS,
  beginReceipt,
  pidAlive,
  readReceipt,
  updateReceipt,
} from './restart.mjs'

/**
 * 本次宿主实例的身份。单看 pid 不足以区分前后两轮重启（pid 可能复用），
 * 因此附带本进程的启动时间；两者一起变化才算「换了新宿主」。
 */
const BOOT_ID = `${process.pid}-${Math.round(
  typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin)
    ? performance.timeOrigin
    : Date.now() - process.uptime() * 1_000,
)}`

/**
 * Helper 的最坏运行时长：退出等待 + 收尾 + 间隙，加上主路径与 bundle-id 回退
 * 的全部启动确认轮次（旧实现固定 90s 守卫，短于 helper 最坏路径，会在 helper
 * 仍在收尾时放行第二次点击，造成两个 helper 并发）。
 */
const HELPER_MAX_GUARD_MS =
  QUIT_WAIT_MS + SETTLE_MS + PAUSE_MS + (LAUNCH_TRIES + 2) * (LAUNCH_WAIT_MS + CONFIRM_MS) + 30_000
/** 守卫续期上限：每次到期先探测 helper 是否仍在运行，存活则续期。 */
const GUARD_TICK_MS = 15_000
/**
 * 首次探测间隔：helper 常在几百毫秒内退出（重拉失败、平台不支持、用户提前关掉 App），
 * 先用短间隔尽快释放守卫，再指数退避到 GUARD_TICK_MS，避免成功后白白空转。
 */
const GUARD_FIRST_TICK_MS = 250

/**
 * Restart guard: releases `state.restarting` only once the helper has actually
 * exited (or the hard cap is reached), so a still-running helper can never race
 * a second click into launching a second helper.
 */
export function armRestartGuard(state, helperPid, {
  tickMs = GUARD_TICK_MS,
  firstTickMs = Math.min(GUARD_FIRST_TICK_MS, tickMs),
  maxGuardMs = HELPER_MAX_GUARD_MS,
  isAlive = pidAlive,
} = {}) {
  const deadline = Date.now() + maxGuardMs
  let delay = firstTickMs
  const arm = () => {
    clearTimeout(state.guardTimer)
    state.guardTimer = setTimeout(() => {
      if (Date.now() < deadline && isAlive(helperPid)) {
        delay = Math.min(tickMs, delay * 2)
        arm()
        return
      }
      state.restarting = false
    }, delay)
    state.guardTimer.unref?.()
  }
  arm()
}

const DESKTOP_HOST_ENTRY = /[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/](?:index|main)\.(?:js|mjs|cjs)$/
const DSH_PACKAGE_ENTRY = /[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/][^\\/]+\.(?:js|mjs|cjs)$/
/**
 * A CLI carrier: `@deepseek-ai/dsh` under `node_modules`, or a `dsh`-named
 * executable. The name alone is not enough — `/home/x/dsh-notes/main.js` must
 * not be mistaken for a carrier.
 */
const CLI_ENTRY = /(?:^|[\\/])@deepseek-ai[\\/]dsh[\\/]|(?:^|[\\/])dsh(?:\.(?:js|mjs|cjs))?$/

const HELPER_SOURCE = fileURLToPath(new URL('./restart.mjs', import.meta.url))
const HELPER_DIRECTORY = join(tmpdir(), 'dsh-restart')

/* ---------------------------------------------------------------- detection */

// Same set `isLoopbackAddress` accepts for the peer: `0.0.0.0` is not a
// loopback address (it is "unspecified"), so it must not sneak past the Host
// header check just because the socket test is stricter.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost'
}

/* ------------------------------------------------------------- preflight */

/**
 * 当前 profile 目录。不同 DSH 版本暴露的 profileContext 字段并不一致：
 * 0.3 有 `dir`，0.4 的公开类型只列出 overlayPaths。依次尝试 context、
 * DSH_PROFILE_DIR、启动参数里的 profile 路径、DSH_HOME/HOME 默认位置。
 * 这里只解析路径，不读写任何文件；解析不到返回空串，调用方按「没有信息」放行。
 */
export function resolveProfileDir(ctx, { env = process.env, argv = process.argv } = {}) {
  try {
    const profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
    if (typeof profileContext?.dir === 'string' && profileContext.dir !== '') return profileContext.dir
  } catch {}
  if (typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR !== '') return env.DSH_PROFILE_DIR
  for (const argument of argv.slice(1)) {
    if (typeof argument !== 'string') continue
    const match = /^(.*?[\\/]profiles[\\/][^\\/]+)[\\/]?$/.exec(argument)
    if (match !== null && /[\\/]\.dsh[\\/]profiles[\\/]|[\\/]profiles[\\/]/.test(argument)) return match[1]
  }
  const home = env.HOME || env.USERPROFILE || homedir()
  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : home ? join(home, '.dsh') : ''
  if (dshHome === '') return ''
  let profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE !== '' ? env.DSH_PROFILE : ''
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--profile' && typeof argv[index + 1] === 'string' && argv[index + 1] !== '') {
      profile = argv[index + 1]
      break
    }
    if (typeof argument === 'string' && argument.startsWith('--profile=') && argument.length > '--profile='.length) {
      profile = argument.slice('--profile='.length)
      break
    }
  }
  if (profile === '') profile = argv.slice(1).includes('web') ? 'web' : 'desktop'
  return join(dshHome, 'profiles', profile)
}

/**
 * 每个 profile 一份回执，避免 desktop / web / headless 并行时互相覆盖，
 * 也避免另一个 profile 的重启结果被当前页面误当成自己的。
 */
export function receiptPathFor(helperDirectory, profileDir = '') {
  const key = createHash('sha256').update(profileDir || 'default').digest('hex').slice(0, 12)
  return join(helperDirectory, `last-restart-${key}.json`)
}

/**
 * 探测会被重启打断的活跃工作：正在跑的 Agent 回合与会话名下的后台 job。
 * 只用公开的 `agents.list()` / `jobs.list(caller)`；服务缺失或探测抛错一律
 * 返回 `available:false, active:false`（fail-open），不能因为探测异常把按钮锁死。
 */
export function inspectActiveWork(ctx) {
  const unavailable = { available: false, active: false, tasks: 0, jobs: 0 }
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : undefined
    if (typeof agents?.list !== 'function' || typeof jobs?.list !== 'function') return unavailable
    const liveAgents = agents.list()
    if (!Array.isArray(liveAgents)) return unavailable

    let tasks = 0
    for (const agent of liveAgents) {
      if (agent === null || typeof agent !== 'object') continue
      let busy = agent.status === 'running'
      if (!busy && agent.inbox !== null && typeof agent.inbox === 'object') {
        const pendingTurn = Array.isArray(agent.inbox.nextTurn) ? agent.inbox.nextTurn.length : 0
        const pendingStep = Array.isArray(agent.inbox.nextStep) ? agent.inbox.nextStep.length : 0
        busy = pendingTurn + pendingStep > 0
      }
      if (busy) tasks += 1
    }

    let runningJobs = 0
    const seen = new Set()
    // DSH 0.4: `jobs.list()` 不带 caller 只返回 unowned；要看到各会话的 job，
    // 需要按每个 live agent 的 SessionId 再查一次，并按 id 去重。
    const rosters = [undefined, ...liveAgents.map((agent) => agent?.id).filter((id) => id !== undefined && id !== null)]
    for (const caller of rosters) {
      let list
      try {
        list = jobs.list(caller)
      } catch {
        continue
      }
      if (!Array.isArray(list)) continue
      for (const job of list) {
        if (job === null || typeof job !== 'object') continue
        if (job.status !== 'running' && job.status !== 'stopping') continue
        const key = job.id === undefined || job.id === null ? job : `id:${String(job.id)}`
        if (seen.has(key)) continue
        seen.add(key)
        runningJobs += 1
      }
    }
    return { available: true, active: tasks > 0 || runningJobs > 0, tasks, jobs: runningJobs }
  } catch {
    return unavailable
  }
}

/**
 * 插件管理器在 `<profile>/.plugin-manager/run.json` 记录的安装锁。
 * pid 仍存活 => 正在安装/卸载，重启会打断写盘；pid 已死或文件损坏 => 放行，
 * 不清理文件（那是管理器自己的状态，插件没有写权限上的所有权）。
 */
export function inspectInstallLock(profileDir, deps = {}) {
  if (typeof profileDir !== 'string' || profileDir === '') return { locked: false }
  const path = join(profileDir, '.plugin-manager', 'run.json')
  const exists = deps.exists ?? existsSync
  const read = deps.read ?? ((file) => readFileSync(file, 'utf8'))
  const alive = deps.isAlive ?? pidAlive
  try {
    if (!exists(path)) return { locked: false }
  } catch {
    return { locked: false }
  }
  let record
  try {
    record = JSON.parse(read(path))
  } catch {
    return { locked: false, unreadable: true }
  }
  const pid = record !== null && typeof record === 'object' ? Number(record.pid) : NaN
  if (!Number.isSafeInteger(pid) || pid <= 0) return { locked: false, unreadable: true }
  return alive(pid) ? { locked: true, pid } : { locked: false }
}

function entryFromArgv(argv) {
  for (const argument of argv.slice(1)) {
    if (typeof argument !== 'string' || argument === '') continue
    if (argument.startsWith('-') || /^\d+$/.test(argument)) continue
    return argument
  }
  return undefined
}

function stripContentsMacOS(execPath) {
  const match = /^(.*?)\/Contents\/MacOS\/[^/]+$/.exec(execPath)
  return match === null ? undefined : match[1]
}

// Info.plist 解析结果按 appPath 记忆化（`/status` 轮询期间每 1.2s 调一次 detectTarget，
// 没必要重复读盘）；mtime/size 变化或读取失败时失效重读。
const plistCache = new Map()

function readPlistString(appPath, key) {
  const path = join(appPath, 'Contents', 'Info.plist')
  try {
    const info = statSync(path)
    let entry = plistCache.get(appPath)
    if (entry === undefined || entry.mtimeMs !== info.mtimeMs || entry.size !== info.size) {
      entry = { mtimeMs: info.mtimeMs, size: info.size, text: readFileSync(path, 'utf8'), values: new Map() }
      plistCache.set(appPath, entry)
    }
    if (entry.values.has(key)) return entry.values.get(key)
    const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(entry.text)
    const value = match === null ? undefined : match[1]
    entry.values.set(key, value)
    return value
  } catch {
    plistCache.delete(appPath)
    return undefined
  }
}

/**
 * Which DSH flavour is this process part of?
 *
 * Returns a target description, or a description with `mode: undefined` plus a
 * `reason` in `diagnostics` when this process cannot restart itself from here.
 */
export function detectTarget(options = {}) {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const pid = options.pid ?? process.pid
  const ppid = options.ppid ?? process.ppid
  const platform = options.platform ?? osPlatform()
  const execPath = options.execPath ?? process.execPath

  const forced = typeof env.DSH_RESTART_MODE === 'string' ? env.DSH_RESTART_MODE.trim() : ''
  if (forced === 'off') {
    return { mode: undefined, platform, diagnostics: { platform, forcedMode: 'off', reason: 'disabled-by-mode' } }
  }

  const entry = entryFromArgv(argv) ?? argv[1]
  const entryText = typeof entry === 'string' ? entry : ''
  const diagnostics = {
    platform,
    entry: entry ?? null,
    electronNode: env.ELECTRON_RUN_AS_NODE === '1',
    forcedMode: forced || null,
    pid,
    ppid,
  }

  // Only the two platforms this plugin is built and verified for. Everything
  // else reports unsupported-platform instead of guessing at a launch strategy.
  if (platform !== 'darwin' && platform !== 'win32') {
    return { mode: undefined, platform, diagnostics: { ...diagnostics, reason: 'unsupported-platform' } }
  }

  const desktop =
    forced === 'desktop' ||
    (forced === '' && env.ELECTRON_RUN_AS_NODE === '1' && DESKTOP_HOST_ENTRY.test(entryText) && ppid > 1)

  if (desktop) {
    let appPath
    let mainBinary
    let appId
    if (platform === 'darwin') {
      appPath = stripContentsMacOS(execPath)
      if (appPath === undefined) {
        const marker = entryText.indexOf('/Contents/Resources/')
        if (marker > 0) appPath = entryText.slice(0, marker)
      }
      mainBinary = execPath
      appId = appPath === undefined ? undefined : readPlistString(appPath, 'CFBundleIdentifier') ?? DEFAULT_APP_ID
    } else {
      appPath = execPath
      mainBinary = execPath
      appId = undefined
    }
    if (appPath === undefined || appPath === '') {
      return { mode: undefined, platform, diagnostics: { ...diagnostics, reason: 'app-bundle-not-found' } }
    }
    return {
      mode: 'desktop',
      platform,
      appPath,
      appId,
      mainBinary,
      mainPid: ppid,
      hostPid: pid,
      launchEnvironment: platform === 'darwin' ? 'minimal (LaunchServices, clean env)' : 'clean (no ELECTRON_RUN_AS_NODE)',
      diagnostics,
    }
  }

  const cli = DSH_PACKAGE_ENTRY.test(entryText) || CLI_ENTRY.test(entryText)
  if (forced === 'cli' || (forced === '' && cli && ppid > 1)) {
    return {
      mode: 'cli',
      platform,
      appPath: execPath,
      appId: undefined,
      mainBinary: undefined,
      mainPid: null,
      hostPid: pid,
      args: argv.slice(1),
      // Node flags (`--expose-internals`, `--max-old-space-size`, …) live in
      // execArgv, not argv; without them a relaunch is not the same command.
      execArgv: options.execArgv ?? process.execArgv,
      // The replacement inherits the carrier's working directory so relative
      // paths in argv keep resolving; the helper falls back to HOME if it is gone.
      cwd: options.cwd ?? process.cwd(),
      launchEnvironment: 'inherited (node / electron-as-node)',
      diagnostics,
    }
  }

  return { mode: undefined, platform, diagnostics: { ...diagnostics, reason: 'not-a-dsh-carrier' } }
}

export function nodeModeVariables(env) {
  const found = []
  for (const name of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'NODE_REPL_EXTERNAL_MODULE',
    'DSH_DESKTOP_NODE_EXECUTABLE',
  ]) {
    if (typeof env[name] === 'string' && env[name] !== '') found.push(name)
  }
  return found
}

function describeTarget(target) {
  return {
    supported: target.mode !== undefined,
    mode: target.mode ?? null,
    platform: target.platform,
    reason: target.diagnostics?.reason ?? null,
    appPath: target.appPath ?? null,
    appId: target.appId ?? null,
    mainBinary: target.mainBinary ?? null,
    mainPid: target.mainPid ?? null,
    hostPid: target.hostPid ?? null,
    launchEnvironment: target.launchEnvironment ?? null,
    inheritedNodeMode: nodeModeVariables(process.env),
    diagnostics: target.diagnostics ?? null,
  }
}

/* -------------------------------------------------------------------- http */

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(JSON.stringify(body))
}

function ok(res, value) {
  sendJson(res, 200, { ok: true, value })
}

function fail(res, status, code, message, extra = {}) {
  sendJson(res, status, { ok: false, error: { code, message }, ...extra })
}

/**
 * Read and parse a JSON object body with a hard size cap and an overall read
 * timeout (DR-9).  Rejections are classified by `error.message` so the route
 * guard can answer 400 (`invalid-body`), 408 (`body-timeout`) or 413
 * (`body-too-large`); any other failure (e.g. a stream `ECONNRESET`) stays an
 * unexpected error and becomes a 500 `bridge/failed`, never a 403 bad-token.
 */
export function readJsonBody(req, timeoutMs = BODY_READ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    let timer
    const settle = (error, value) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (error !== undefined) reject(error)
      else resolve(value)
    }
    timer = setTimeout(() => settle(new Error('body-timeout')), timeoutMs)
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // Do not destroy the socket here: `req` and `res` share it, so tearing
        // it down would swallow the 413 the caller is about to write. Stop
        // reading and let the handler answer; the body is discarded.
        req.removeAllListeners('data')
        if (typeof req.resume === 'function') req.resume()
        settle(new Error('body-too-large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        settle(undefined, {})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          settle(new Error('invalid-body'))
          return
        }
        settle(undefined, parsed)
      } catch {
        settle(new Error('invalid-body'))
      }
    })
    req.on('error', (error) => {
      settle(error instanceof Error ? error : new Error('request-stream-error'))
    })
  })
}

function ownOrigins(webServer) {
  const origins = new Set(['dsh-app://app'])
  try {
    const origin = webServer.getOrigin()
    if (typeof origin === 'string' && origin !== '') origins.add(origin)
  } catch {}
  return origins
}

export function isTrustedRequest(req, webServer) {
  const address = req.socket?.remoteAddress
  if (!isLoopbackAddress(address)) return false
  const host = req.headers?.host
  // Host 缺失/为空直接拒绝（与 DSH 自身的 isTrustedApiRequest 对齐），不能跳过校验。
  if (typeof host !== 'string' || host === '') return false
  let hostname = host
  const bracket = /^\[([^\]]+)\]/.exec(host)
  if (bracket !== null) hostname = bracket[1]
  else hostname = host.split(':')[0]
  if (!LOOPBACK_HOSTS.has(`${hostname}`.toLowerCase())) return false
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers?.origin
  if (typeof origin === 'string' && origin !== '') {
    // `Origin: null` 来自沙箱 iframe / file: 等不透明来源，一律拒绝（不再当缺失处理）。
    if (origin === 'null') return false
    return ownOrigins(webServer).has(origin)
  }
  return true
}

/**
 * The host's own gate for plugin routes: its Host/Origin fence plus the browser
 * credential it minted for the window that is driving this instance.
 * `isTrustedRequest` only proves the caller is local, and any page in the user's
 * browser is local too, so the connection check has to run first.
 *
 * DSH 0.3 removed `ctx.connection.requestRejection(req)` — a status number, or
 * `undefined` to admit — and replaced it with `ctx.connection.admit(request)`,
 * which answers `{ peer }` to admit or `{ rejection: 401 | 403 | 503 }` to refuse.
 * A host that only offers the old method (DSH 0.2.x) keeps working; a host that
 * offers both is driven through `admit`. Everything else — no service, neither
 * method, an answer that is not one of those shapes, or a throw — fails closed,
 * because a missing gate must never read as an admitted request.
 *
 * `trustRequest` rebuilds the request passed to `admit` in the host's
 * `ConnectionTrustRequest` shape as observed on DSH 0.3 (headers, method, url,
 * transport, signal, socket). `url` intentionally stays a string when the Host
 * is malformed instead of throwing in `new URL`, and `signal` is a fresh
 * non-aborted AbortSignal. Re-check this contract against DSH 0.4 once its
 * source is available (only the 0.3 host was verified; installed DSH was
 * 0.3.0-rc.5 when this was written).
 */
function trustRequest(req) {
  const socket = req?.socket
  const host = req?.headers?.host
  let url
  try {
    url = typeof host === 'string' && host !== '' ? new URL(req?.url ?? '/', `http://${host}`).href : req?.url
  } catch {
    url = req?.url
  }
  return {
    headers: req?.headers ?? {},
    method: req?.method,
    url,
    transport: 'http',
    signal: new AbortController().signal,
    socket: socket === undefined || socket === null ? undefined : { destroyed: socket.destroyed === true },
  }
}

export function requestRejection(connection, req) {
  if (connection === null || typeof connection !== 'object') return 403
  try {
    if (typeof connection.admit === 'function') {
      const admission = connection.admit(trustRequest(req))
      if (admission === null || typeof admission !== 'object') return 403
      if ('peer' in admission) return undefined
      const rejection = admission.rejection
      return typeof rejection === 'number' ? rejection : 403
    }
    if (typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(req)
      return rejection === undefined || typeof rejection === 'number' ? rejection : 403
    }
  } catch {
    return 403
  }
  return 403
}

/* ------------------------------------------------------------------ helper */

function clampDelay(value) {
  if (!Number.isFinite(value)) return DEFAULT_DELAY_MS
  return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.round(value)))
}

function ensureHelperScript(directory = HELPER_DIRECTORY) {
  if (!existsSync(HELPER_SOURCE)) throw new Error(`helper script missing: ${HELPER_SOURCE}`)
  mkdirSync(directory, { recursive: true })
  const destination = join(directory, 'restart.mjs')
  const source = readFileSync(HELPER_SOURCE)
  let current
  try {
    current = readFileSync(destination)
  } catch {}
  if (current !== undefined && current.equals(source)) return destination
  // 内容有变化才写：先落到同目录临时文件再 rename 原子替换，
  // 避免直接覆盖其它实例正在读取/执行的助手脚本。
  const staging = `${destination}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(staging, source)
  try {
    renameSync(staging, destination)
  } catch (error) {
    try {
      unlinkSync(staging)
    } catch {}
    throw error
  }
  return destination
}

/**
 * Remove helper logs and orphaned task files left behind by earlier runs.
 *
 * A helper that dies before it finishes never deletes its own `target-*.json`,
 * and every restart writes a fresh log, so the directory would grow without
 * bound. Only files older than a week are touched, so a restart that is still
 * in flight is never disturbed.
 */
function sweepHelperDirectory(directory = HELPER_DIRECTORY, maxAgeMs = TEMP_MAX_AGE_MS) {
  let entries
  try {
    entries = readdirSync(directory)
  } catch {
    return 0
  }
  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  for (const entry of entries) {
    if (!/^(?:restart-.*\.log|target-.*\.json|last-restart-[0-9a-f]{12}\.json)$/.test(entry)) continue
    const path = join(directory, entry)
    try {
      if (statSync(path).mtimeMs >= cutoff) continue
      unlinkSync(path)
      removed += 1
    } catch {}
  }
  return removed
}

export function buildTargetFile(target, settings) {
  return {
    mode: target.mode,
    hostPid: target.hostPid,
    mainPid: target.mainPid ?? null,
    appPath: target.appPath,
    appId: target.appId ?? null,
    mainBinary: target.mainBinary ?? null,
    args: target.args ?? [],
    execArgv: Array.isArray(target.execArgv) ? target.execArgv : [],
    cwd: target.cwd ?? null,
    logPath: settings.logPath,
    delayMs: settings.delayMs,
    dryRun: settings.dryRun === true,
    ...(typeof settings.restartId === 'string' ? { restartId: settings.restartId } : {}),
    ...(typeof settings.receiptPath === 'string' ? { receiptPath: settings.receiptPath } : {}),
  }
}

function writeTargetFile(target, settings, directory = HELPER_DIRECTORY) {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `target-${process.pid}-${Date.now()}.json`)
  writeFileSync(path, JSON.stringify(buildTargetFile(target, settings)))
  return path
}

async function spawnHelper(scriptPath, targetPath, logPath) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  const child = spawn(process.execPath, [scriptPath, targetPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  })
  const pid = await new Promise((resolve, reject) => {
    child.once('spawn', () => resolve(child.pid))
    child.once('error', reject)
  })
  child.unref()
  // The helper writes its first log line straight away. If it dies without
  // writing one, the bridge must report a failure instead of leaving the button
  // stuck on "waiting" until the UI times out.
  const deadline = Date.now() + HELPER_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (existsSync(logPath)) return { pid, started: true }
    if (child.exitCode !== null || child.signalCode !== null) break
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  return { pid, started: existsSync(logPath) }
}

/* -------------------------------------------------------------------- apply */

export function apply(ctx, config, deps = {}) {
  const logger = typeof ctx?.logger === 'function' ? ctx.logger(PLUGIN_NAME) : undefined
  // Test seams (DR-6/DR-10): production callers never pass `deps`; tests can
  // inject a fake target detector / helper launcher and a short body timeout.
  const detect = typeof deps.detectTarget === 'function' ? deps.detectTarget : detectTarget
  const spawnRestartHelper = typeof deps.spawnHelper === 'function' ? deps.spawnHelper : spawnHelper
  const bodyTimeoutMs =
    Number.isFinite(deps.bodyTimeoutMs) && deps.bodyTimeoutMs >= 0 ? deps.bodyTimeoutMs : BODY_READ_TIMEOUT_MS
  const helperDirectory =
    typeof deps.helperDirectory === 'string' && deps.helperDirectory !== '' ? deps.helperDirectory : HELPER_DIRECTORY
  const profileDir = typeof deps.profileDir === 'string' ? deps.profileDir : resolveProfileDir(ctx)
  const workProbe = typeof deps.inspectActiveWork === 'function' ? deps.inspectActiveWork : () => inspectActiveWork(ctx)
  const lockProbe =
    typeof deps.inspectInstallLock === 'function' ? deps.inspectInstallLock : () => inspectInstallLock(profileDir)
  const receiptPath = receiptPathFor(helperDirectory, profileDir)
  const readPreflight = () => {
    let busy
    try {
      busy = workProbe()
    } catch {}
    let lock
    try {
      lock = lockProbe()
    } catch {}
    return {
      busy: {
        available: busy?.available === true,
        active: busy?.active === true,
        tasks: Number.isFinite(busy?.tasks) ? busy.tasks : 0,
        jobs: Number.isFinite(busy?.jobs) ? busy.jobs : 0,
      },
      installLock:
        lock?.locked === true
          ? { locked: true, ...(Number.isInteger(lock.pid) ? { pid: lock.pid } : {}) }
          : { locked: false },
    }
  }
  const log = (level, ...rest) => {
    if (logger !== undefined && typeof logger[level] === 'function') logger[level](...rest)
  }
  const webServer = ctx.webServer
  const connection = ctx.connection
  const state = { restarting: false, lastRequest: null, guardTimer: undefined }
  // Handed out by `status` and required by `restart`, so a cross-site form post
  // that carries neither `Origin` nor `Sec-Fetch-Site` cannot trigger a restart.
  const token = randomUUID()

  const settings = (override = {}) => {
    const dryRun = override.dryRun === true || config?.dryRun === true || process.env.DSH_RESTART_DRY_RUN === '1'
    const delayMs = clampDelay(override.delayMs ?? config?.delayMs)
    return {
      dryRun,
      delayMs,
      logPath: join(helperDirectory, `restart-${Date.now()}.log`),
    }
  }

  const statusValue = (override) => {
    const target = detect()
    const resolved = settings(override)
    const preflight = readPreflight()
    return {
      ...describeTarget(target),
      delayMs: resolved.delayMs,
      dryRun: resolved.dryRun,
      restarting: state.restarting,
      bootId: BOOT_ID,
      busy: preflight.busy,
      installLock: preflight.installLock,
      lastRestart: readReceipt(receiptPath),
      lastRequest: state.lastRequest,
      logDirectory: helperDirectory,
      token,
    }
  }

  const restart = async (override) => {
    if (state.restarting) {
      return {
        status: 202,
        body: {
          ok: true,
          value: {
            alreadyRequested: true,
            restarting: true,
            restartId: state.lastRequest?.id ?? null,
          },
        },
      }
    }
    const target = detect()
    const resolved = settings(override)
    if (target.mode === undefined) {
      return {
        status: 409,
        body: {
          ok: false,
          error: { code: 'restart/unsupported', message: 'This DSH process cannot restart itself from here.' },
          diagnostics: target.diagnostics,
        },
      }
    }
    if (resolved.dryRun) {
      return {
        status: 200,
        body: {
          ok: true,
          value: {
            accepted: false,
            dryRun: true,
            plan: buildTargetFile(target, resolved),
          },
        },
      }
    }
    const preflight = readPreflight()
    if (preflight.installLock.locked) {
      return {
        status: 409,
        body: {
          ok: false,
          error: {
            code: 'restart/installation-in-progress',
            message: 'A plugin installation or removal is in progress; try again when it finishes.',
          },
          installLock: preflight.installLock,
        },
      }
    }
    if (preflight.busy.active && override?.force !== true) {
      return {
        status: 409,
        body: {
          ok: false,
          error: {
            code: 'restart/busy',
            message: 'Active tasks or background jobs would be interrupted. Retry with force:true to restart anyway.',
          },
          busy: preflight.busy,
          forceable: true,
        },
      }
    }
    // Claim the slot before the first await: spawning the helper takes up to
    // HELPER_START_TIMEOUT_MS, and a second click inside that window would
    // otherwise start a second helper.
    state.restarting = true
    let restartId
    let requestedAtMs
    try {
      restartId = randomUUID()
      requestedAtMs = Date.now()
      const runSettings = { ...resolved, restartId, receiptPath }
      beginReceipt(receiptPath, {
        id: restartId,
        mode: target.mode,
        hostPid: target.hostPid,
        mainPid: target.mainPid ?? null,
        logPath: resolved.logPath,
        requestedAtMs,
      })
      const scriptPath = ensureHelperScript(helperDirectory)
      const targetPath = writeTargetFile(target, runSettings, helperDirectory)
      const started = await spawnRestartHelper(scriptPath, targetPath, resolved.logPath)
      if (!started.started) {
        try {
          unlinkSync(targetPath)
        } catch {}
        state.restarting = false
        updateReceipt(receiptPath, restartId, {
          state: 'failed',
          reason: 'helper-exited',
          finishedAtMs: Date.now(),
          durationMs: Math.max(0, Date.now() - requestedAtMs),
        })
        log('error', 'restart helper exited before it started', {
          helperPid: started.pid,
          logPath: resolved.logPath,
        })
        return {
          status: 500,
          body: {
            ok: false,
            error: {
              code: 'restart/helper-exited',
              message: `The restart helper exited without starting (no log at ${resolved.logPath}).`,
            },
          },
        }
      }
      const helperPid = started.pid
      state.lastRequest = {
        id: restartId,
        at: new Date().toISOString(),
        mode: target.mode,
        helperPid,
        logPath: resolved.logPath,
      }
      // 守卫以 helperPid 存活为续期依据：helper 最坏路径（QUIT_WAIT 90s + 多轮
      // 启动确认）远超固定 90s；固定定时器会在 helper 仍在收尾时放行第二次点击。
      armRestartGuard(state, helperPid)
      log('info', 'restart helper started', {
        helperPid,
        mode: target.mode,
        logPath: resolved.logPath,
      })
      return {
        status: 202,
        body: {
          ok: true,
          value: { accepted: true, mode: target.mode, helperPid, logPath: resolved.logPath, restartId },
        },
      }
    } catch (error) {
      state.restarting = false
      if (typeof restartId === 'string') {
        updateReceipt(receiptPath, restartId, {
          state: 'failed',
          reason: 'spawn-failed',
          finishedAtMs: Date.now(),
          durationMs: Math.max(0, Date.now() - (requestedAtMs ?? Date.now())),
        })
      }
      log('error', 'restart helper could not be started', error)
      return {
        status: 500,
        body: {
          ok: false,
          error: { code: 'restart/spawn-failed', message: String(error?.message ?? error) },
        },
      }
    }
  }

  const guard = (handler, { mutating }) => async (req, res, peer) => {
    // DSH 0.3 authorizes every WebServer route itself — routes default to
    // `auth: 'required'` — and hands the admitted Peer to the handler. That
    // admission already ran the host's Host/Origin fence and the browser
    // credential verifier, so re-deciding it here from a rebuilt request only
    // adds a second, weaker copy of the same gate that can disagree with the
    // real one. Hosts that do not authorize routes (0.2) pass no Peer and get
    // the explicit connection gate instead.
    const rejection = peer == null ? requestRejection(connection, req) : undefined
    if (rejection !== undefined) {
      fail(res, rejection, 'bridge/unauthorized', 'This request did not come from the DSH window that owns this instance.')
      return
    }
    if (!isTrustedRequest(req, webServer)) {
      fail(res, 403, 'bridge/forbidden', 'Only local requests from this DSH instance are allowed.')
      return
    }
    if (mutating && req.method !== 'POST') {
      fail(res, 405, 'bridge/method-not-allowed', 'Use POST for this endpoint.')
      return
    }
    try {
      await handler(req, res)
    } catch (error) {
      const message = error?.message
      const status =
        message === 'invalid-body' ? 400 : message === 'body-too-large' ? 413 : message === 'body-timeout' ? 408 : 500
      const code =
        status === 400
          ? 'bridge/invalid-body'
          : status === 413
            ? 'bridge/body-too-large'
            : status === 408
              ? 'bridge/body-timeout'
              : 'bridge/failed'
      fail(res, status, code, 'The restart bridge could not handle this request.')
      log('warn', 'bridge request failed', error)
    }
  }

  return ctx.effect(() => {
    const swept = sweepHelperDirectory(helperDirectory)
    if (swept > 0) log('info', 'swept stale helper files', { removed: swept, directory: helperDirectory })
    const disposers = []
    disposers.push(
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/status`,
        // 显式声明认证要求，不把安全属性寄存在宿主默认值上（0.3 默认即 required）。
        auth: 'required',
        handler: guard(async (_req, res) => {
          ok(res, statusValue())
        }, { mutating: false }),
      }),
    )
    disposers.push(
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/restart`,
        auth: 'required',
        handler: guard(
          async (req, res) => {
            let body = {}
            if (req.method === 'POST') {
              // Let every rejection reach the guard: malformed/oversized/timed-out
              // bodies and stream errors keep their own status instead of being
              // swallowed into `{}` and misreported as a bad token (DR-9).
              body = await readJsonBody(req, bodyTimeoutMs)
            }
            // The token is defence in depth on top of isTrustedRequest: it stops
            // a cross-site form post from a browser that sends neither `Origin`
            // nor `Sec-Fetch-Site`. It must be the one `status` just handed out.
            if (body.token !== token) {
              fail(res, 403, 'bridge/bad-token', 'Fetch the status endpoint first; its token is required.')
              return
            }
            const result = await restart(body)
            sendJson(res, result.status, result.body)
          },
          { mutating: true },
        ),
      }),
    )
    return () => {
      clearTimeout(state.guardTimer)
      for (const dispose of [...disposers].reverse()) dispose()
    }
  }, 'dsh-restart: bridge routes')
}
