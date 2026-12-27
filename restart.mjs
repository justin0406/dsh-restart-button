/**
 * DSH restart helper.
 *
 * Runs in its own process (outside the DSH host) so that it survives the
 * process tree it has to replace.  It is started by the host half through
 * `node restart.mjs <target.json>`; everything it needs lives in that JSON
 * file, which is deleted again on the way out.
 *
 * Two modes are supported:
 *   - desktop : the DSH desktop app (Electron shell + bundled desktop host)
 *   - cli     : `dsh web ...` running under a plain Node / Electron-as-node
 */
import { appendFileSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { platform as osPlatform, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const PLATFORM = osPlatform()
const IS_WINDOWS = PLATFORM === 'win32'
const IS_MAC = PLATFORM === 'darwin'
/** Platforms this helper can drive; the host half refuses everything else. */
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32'])

const numberFromEnv = (name, fallback) => {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

export const DEFAULT_DELAY_MS = 900
/** How long a quit request may take before we conclude the user cancelled it. */
export const QUIT_WAIT_MS = numberFromEnv('DSH_RESTART_QUIT_WAIT_MS', 90_000)
/** How long the old app may take to fully disappear once its main process exited. */
export const SETTLE_MS = numberFromEnv('DSH_RESTART_SETTLE_MS', 6_000)
/** Quiet moment between teardown and the first launch. */
export const PAUSE_MS = numberFromEnv('DSH_RESTART_PAUSE_MS', 3_000)
/** A relaunched instance must stay alive this long before we call it a success. */
export const CONFIRM_MS = numberFromEnv('DSH_RESTART_CONFIRM_MS', 3_000)
/** How long to wait for a launched instance to appear at all. */
export const LAUNCH_WAIT_MS = numberFromEnv('DSH_RESTART_LAUNCH_WAIT_MS', 15_000)
export const LAUNCH_TRIES = numberFromEnv('DSH_RESTART_LAUNCH_TRIES', 4)
/** How long a process may take to exit after we ask it to. */
const PROCESS_WAIT_MS = numberFromEnv('DSH_RESTART_PROCESS_WAIT_MS', 20_000)
/** On Windows a plain window close only hides DSH to the tray; force it down after this. */
export const QUIT_GRACE_MS = numberFromEnv('DSH_RESTART_QUIT_GRACE_MS', 8_000)
export const POLL_MS = 120
/** 等 osascript 投递退出 AppleEvent 的上限；卡住也不能阻塞后续「等主进程退出」计时。 */
export const QUIT_REQUEST_TIMEOUT_MS = numberFromEnv('DSH_RESTART_OSASCRIPT_TIMEOUT_MS', 5_000)
const WINDOW_VISIBLE_TIMEOUT_MS = 90_000

/* ------------------------------------------------------------------ tables */

/** `ps -A -o pid= -o ppid= -o args=` stdout → Map<pid, { ppid, args }>. */
export function parsePosixProcessTable(text) {
  const table = new Map()
  for (const line of String(text).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line)
    if (match === null) continue
    table.set(Number(match[1]), { ppid: Number(match[2]), args: match[3] ?? '' })
  }
  return table
}

/** PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json -Compress` → Map. */
export function parseWindowsProcessTable(text) {
  const table = new Map()
  const raw = String(text).trim()
  if (raw === '') return table
  let rows
  try {
    rows = JSON.parse(raw)
  } catch {
    return table
  }
  if (!Array.isArray(rows)) rows = [rows]
  for (const row of rows) {
    const pid = Number(row?.ProcessId)
    if (!Number.isInteger(pid) || pid <= 0) continue
    table.set(pid, {
      ppid: Number(row?.ParentProcessId ?? 0),
      args: typeof row?.CommandLine === 'string' ? row.CommandLine : '',
      executable: typeof row?.ExecutablePath === 'string' ? row.ExecutablePath : '',
    })
  }
  return table
}

/** Captured output above this is treated as a failed query, never truncated. */
const MAX_CAPTURE_BYTES = 8_000_000

export function runCapture(command, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch {
      resolve(undefined)
      return
    }
    let out = ''
    child.stdout?.setEncoding('utf8')
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish(undefined)
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      out += chunk
      // Truncating the middle out of a process table leaves unparseable JSON,
      // which would then read as "every process is gone". A query we cannot
      // trust has to fail loudly instead.
      if (out.length > MAX_CAPTURE_BYTES) {
        try {
          child.kill('SIGKILL')
        } catch {}
        finish(undefined)
      }
    })
    child.on('error', () => finish(undefined))
    child.on('close', (code) => finish(code === 0 ? out : undefined))
  })
}

/**
 * Snapshot of the process table, or `null` when it could not be read.
 *
 * `null` is not an empty table: callers must treat it as "unknown" and keep
 * waiting rather than conclude that the app is gone.
 */
async function rawProcessTable(platform, capture) {
  if (platform === 'win32') {
    const text = await capture(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
      ],
    )
    if (text === undefined) return null
    const table = parseWindowsProcessTable(text)
    return table.size === 0 ? null : table
  }
  const text = await capture('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'args='])
  if (text === undefined) return null
  const table = parsePosixProcessTable(text)
  // A real `ps -A` always contains at least init, so an empty parse means the
  // output was unusable.
  return table.size === 0 ? null : table
}

/**
 * Short-TTL memo around a table read.  The waits poll every 250 ms; on
 * Windows each uncached read is a full PowerShell + CIM round trip, so
 * without this a 90 s quit wait costs hundreds of them.  A cached `null`
 * (unreadable) keeps its "unknown" semantics for the same window.  Callers
 * that just changed the world (`stopTree` after kills) call `invalidate()`.
 */
export const TABLE_CACHE_MS = 1_000

export function createTableCache(fetch, ttlMs = TABLE_CACHE_MS, now = Date.now) {
  let at = Number.NEGATIVE_INFINITY
  let value
  const read = async () => {
    if (now() - at < ttlMs) return value
    value = await fetch()
    at = now()
    return value
  }
  read.invalidate = () => {
    at = Number.NEGATIVE_INFINITY
  }
  return read
}

const windowsTableCache = createTableCache(() => rawProcessTable('win32', runCapture))

/** Invalidate the Windows table cache after killing something. */
function invalidateTableCache() {
  windowsTableCache.invalidate()
}

export async function processTable(platform = PLATFORM, capture = runCapture) {
  // Only the real (spawn-based) Windows read is worth caching; tests inject
  // their own `capture` and must always see it called.
  if (platform === 'win32' && capture === runCapture) return windowsTableCache()
  return rawProcessTable(platform, capture)
}

/** Children before parents, so that a tree can be signalled bottom-up. */
export function descendantOrder(table, rootPid, excludePid = process.pid) {
  const children = new Map()
  for (const [pid, row] of table) {
    const list = children.get(row.ppid)
    if (list === undefined) children.set(row.ppid, [pid])
    else list.push(pid)
  }
  const order = []
  const seen = new Set()
  const walk = (pid) => {
    if (seen.has(pid)) return
    seen.add(pid)
    const list = children.get(pid)
    if (list !== undefined) for (const child of list) walk(child)
    if (pid !== excludePid) order.push(pid)
  }
  walk(rootPid)
  return order
}

/* ------------------------------------------------------------- environment */

const PASSTHROUGH_PREFIX = 'DSH_RESTART_'

/**
 * Environment for a replacement DSH instance.  A desktop child is *never*
 * allowed to inherit `ELECTRON_RUN_AS_NODE`, otherwise the fresh app starts in
 * Node mode, exits within ~100ms and never opens a window.
 */
export function relaunchEnvironment(mode, environment = process.env) {
  const env = { ...environment }
  if (mode === 'desktop') {
    delete env.ELECTRON_RUN_AS_NODE
    delete env.DSH_DESKTOP_NODE_EXECUTABLE
  }
  delete env.NODE_OPTIONS
  delete env.NODE_REPL_EXTERNAL_MODULE
  return env
}

/**
 * Minimal environment for LaunchServices.  macOS `open` hands the caller's
 * environment to the app it launches, so anything DSH-specific must be gone.
 * Only the caller's own test knobs (`DSH_RESTART_*`) are passed through.
 */
export function cleanLaunchEnvironment(environment = process.env) {
  const env = {
    HOME: environment.HOME ?? '',
    USER: environment.USER ?? '',
    LOGNAME: environment.LOGNAME ?? environment.USER ?? '',
    SHELL: environment.SHELL ?? '/bin/zsh',
    TMPDIR: environment.TMPDIR ?? tmpdir(),
    LANG: environment.LANG ?? 'en_US.UTF-8',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  }
  for (const [key, value] of Object.entries(environment)) {
    if (key.startsWith(PASSTHROUGH_PREFIX)) env[key] = value
  }
  return env
}

/* -------------------------------------------------------------- app process */

/** Prefix every process of this app carries in its command line / path (macOS / Windows). */
export function appRootPrefix(appPath, platform = PLATFORM) {
  const raw = String(appPath)
  if (platform === 'darwin') {
    const normalized = raw.replace(/\/+$/, '')
    return normalized.endsWith('.app') ? `${normalized}/Contents/` : `${normalized}/`
  }
  if (platform === 'win32') {
    const normalized = raw.replace(/[\\/]+$/, '')
    const cut = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
    // Include the trailing separator so C:\Apps\DSH cannot match
    // C:\Apps\DSH-old\unrelated.exe
    return cut > 0 ? normalized.slice(0, cut + 1) : normalized + '\\'
  }
  const normalized = raw.replace(/[\\/]+$/, '')
  return `${normalized === '' ? raw : dirname(normalized)}`
}

const normalizePath = (value) => {
  let path = String(value ?? '')
  if (path.startsWith('/private/')) path = path.slice('/private'.length)
  return path
}

/**
 * Is the main process of the app running?
 *
 * macOS is matched by command line (the main process launches the binary
 * without arguments, or with the legacy `-psn_*` argument).  Windows is matched
 * by executable path.
 */
export function findMainProcesses(target, table, platform = PLATFORM) {
  const found = []
  const windows = platform === 'win32'
  const mainBinary = normalizePath(target.mainBinary ?? target.appPath)
  const appPath = normalizePath(target.appPath)
  for (const [pid, row] of table) {
    if (pid === process.pid) continue
    if (windows) {
      const executable = normalizePath(row.executable ?? '')
      if (executable === '' || executable.toLowerCase() !== appPath.toLowerCase()) continue
      found.push(pid)
      continue
    }
    const args = normalizePath(row.args ?? '')
    if (!args.startsWith(mainBinary)) continue
    const rest = args.slice(mainBinary.length)
    if (rest === '' || /^ -psn_/.test(rest)) found.push(pid)
  }
  return found.sort((a, b) => a - b)
}

/** Every process that belongs to the app bundle / installation directory. */
export function findAppProcesses(target, table, platform = PLATFORM) {
  const windows = platform === 'win32'
  const prefix = normalizePath(appRootPrefix(target.appPath, platform))
  const found = []
  for (const [pid, row] of table) {
    if (pid === process.pid) continue
    const haystack = windows ? normalizePath(row.executable ?? '') : normalizePath(row.args ?? '')
    if (haystack === '') continue
    if (windows) {
      if (haystack.toLowerCase().startsWith(prefix.toLowerCase())) found.push(pid)
    } else if (haystack.startsWith(prefix)) {
      found.push(pid)
    }
  }
  return found.sort((a, b) => a - b)
}

/* ------------------------------------------------------------------ helpers */

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

export function createLogger(logPath) {
  const write = (line) => {
    const text = `[${new Date().toISOString()}] ${line}\n`
    if (logPath === undefined || logPath === null) {
      process.stderr.write(text)
      return
    }
    try {
      appendFileSync(logPath, text)
    } catch {
      process.stderr.write(text)
    }
  }
  return write
}

async function waitFor(predicate, timeoutMs, intervalMs = POLL_MS) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())))
  }
}

async function confirmAlive(predicate, durationMs, intervalMs = 250) {
  const deadline = Date.now() + durationMs
  while (Date.now() < deadline) {
    if (!(await predicate())) return false
    await sleep(intervalMs)
  }
  return predicate()
}

export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/* -------------------------------------------------------------------- stop */

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Stop a process tree, leaves first.  Returns the pids that were signalled. */
export async function stopTree(rootPid, log = () => {}, { signal = 'SIGTERM', graceMs = 4_000 } = {}) {
  const first = await processTable()
  // An unreadable table means we cannot enumerate descendants; fall back to
  // signalling the root itself rather than declaring the tree already gone.
  const order = first === null ? [] : descendantOrder(first, rootPid)
  if (order.length === 0 && !pidAlive(rootPid)) return []
  if (first === null) log(`process table unavailable; stopping ${rootPid} without its descendants`)
  log(`stopping process tree of ${rootPid} (${order.length} descendant(s))`)
  if (IS_WINDOWS) {
    // `taskkill /T` terminates every descendant of the root, and this helper
    // was spawned by that very host — so `/T` kills the helper halfway through
    // the restart.  Kill the snapshot leaves one by one instead;
    // `descendantOrder` already excludes this process.
    for (const pid of order) await runCapture('taskkill', ['/PID', String(pid), '/F'])
    await runCapture('taskkill', ['/PID', String(rootPid), '/F'])
    invalidateTableCache()
    return order.length > 0 ? order : [rootPid]
  }
  for (const pid of order) signalPid(pid, signal)
  signalPid(rootPid, signal)
  const quiet = await waitFor(async () => !(await pidAlive(rootPid)) && (await appTableQuiet(order)), graceMs)
  if (!quiet) {
    const second = await processTable()
    const sweepSet = new Set(second === null ? [] : descendantOrder(second, rootPid))
    for (const pid of order) if (pidAlive(pid)) sweepSet.add(pid)
    const sweep = [...sweepSet]
    log(`process tree of ${rootPid} ignored ${signal}; killing ${sweep.length} process(es)`)
    for (const pid of sweep) signalPid(pid, 'SIGKILL')
    signalPid(rootPid, 'SIGKILL')
  }
  return order
}

async function appTableQuiet(pids) {
  if (pids.length === 0) return true
  for (const pid of pids) if (pidAlive(pid)) return false
  return true
}

/* ------------------------------------------------------------------ launch */

async function launchDesktop(target, log) {
  if (IS_MAC) {
    const openBinary = process.env.DSH_RESTART_OPEN_BIN || '/usr/bin/open'
    log(`launching ${target.appPath} through ${openBinary} with a clean environment`)
    const child = spawn(openBinary, ['-a', target.appPath], {
      detached: true,
      stdio: 'ignore',
      env: cleanLaunchEnvironment(),
    })
    await onceSpawned(child)
    child.unref()
    return
  }
  if (!IS_WINDOWS) {
    log(`unsupported platform ${PLATFORM}: not launching ${target.appPath}`)
    return
  }
  log(`launching ${target.appPath} directly with a clean environment`)
  const child = spawn(target.appPath, [], {
    detached: true,
    stdio: 'ignore',
    cwd: target.cwd ?? undefined,
    env: relaunchEnvironment('desktop'),
    windowsHide: false,
  })
  await onceSpawned(child)
  child.unref()
}

async function launchByBundleId(target, log) {
  const openBinary = process.env.DSH_RESTART_OPEN_BIN || '/usr/bin/open'
  log(`launching bundle ${target.appId} through ${openBinary}`)
  const child = spawn(openBinary, ['-b', target.appId], {
    detached: true,
    stdio: 'ignore',
    env: cleanLaunchEnvironment(),
  })
  await onceSpawned(child)
  child.unref()
}

function onceSpawned(child) {
  return new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
}

/** bundle id 来自 Info.plist，理论上可含引号等字符；拼进 AppleScript 前做白名单校验。 */
export function isSafeBundleId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]+$/.test(value)
}

async function requestQuit(target, log) {
  if (IS_MAC) {
    if (!target.appId) {
      // bundle id 只由 host 侧写入 target.json（那里有默认值兜底）；
      // 这里不再维护第二份默认值，避免将来 bundle id 变更时两处漂移。
      log('no bundle id recorded; skipping LaunchServices quit request')
      return
    }
    const appId = target.appId
    if (!isSafeBundleId(appId)) {
      log(`bundle id ${JSON.stringify(appId)} is not a plain identifier; skipping LaunchServices quit request`)
      return
    }
    log(`asking ${appId} to quit through LaunchServices`)
    try {
      const child = spawn('/usr/bin/osascript', ['-e', `tell application id "${appId}" to quit`], {
        stdio: 'ignore',
      })
      // osascript 在目标 App 无响应/系统授权弹窗等待时可能永不退出；限时后 SIGKILL，
      // 继续走后面的 QUIT_WAIT_MS 等待，最坏墙钟可控。
      await new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          log(`quit request timed out after ${QUIT_REQUEST_TIMEOUT_MS / 1000}s; killing osascript`)
          try {
            child.kill('SIGKILL')
          } catch {}
          finish()
        }, QUIT_REQUEST_TIMEOUT_MS)
        child.once('close', (code) => {
          if (!settled) log(`quit request finished with exit code ${code ?? '?'}`)
          finish()
        })
        child.once('error', (error) => {
          if (!settled) log(`quit request failed: ${error?.message ?? error}`)
          finish()
        })
      })
    } catch (error) {
      log(`quit request could not be started: ${error?.message ?? error}`)
    }
    return
  }
  if (IS_WINDOWS) {
    if (!Number.isInteger(target.mainPid) || target.mainPid <= 0) {
      log('no main process recorded; nothing to close politely')
      return
    }
    // A bare `taskkill /PID` only posts WM_CLOSE, and DSH answers a window
    // close by hiding to the tray — the app never exits.  Give it a short
    // chance to quit on its own, then force the tree down.
    log(`asking ${target.mainPid} to close politely`)
    await runCapture('taskkill', ['/PID', String(target.mainPid)])
    const exited = await waitFor(async () => (await mainProcessCount(target)) === 0, QUIT_GRACE_MS, 250)
    if (exited) {
      log('main process exited after the close request')
      return
    }
    log(
      `main process ignored the close request after ${Math.round(QUIT_GRACE_MS / 1000)}s ` +
        '(DSH hides to the tray instead of quitting); forcing it down',
    )
    // Take the desktop shell down before its host.  The shell supervises the
    // host child and turns every host exit it did not initiate into its fatal
    // recovery dialog ("应用无法启动或已意外停止"), so killing the host first
    // makes that dialog flash up on every plugin restart.  Once the shell is
    // gone there is no supervisor left to report the host exit.
    const table = await processTable()
    const shells = table === null ? [] : findMainProcesses(target, table)
    if (table === null && Number.isInteger(target.mainPid) && pidAlive(target.mainPid)) {
      // An unreadable table cannot tell us which pids to stop; fall back to the
      // shell pid recorded when the plugin loaded.
      shells.push(target.mainPid)
    }
    for (const pid of shells) {
      log(`stopping desktop shell process ${pid} before its host`)
      await runCapture('taskkill', ['/PID', String(pid), '/F'])
    }
    if (Number.isInteger(target.hostPid) && target.hostPid > 0) await stopTree(target.hostPid, log)
    await waitFor(async () => (await mainProcessCount(target)) === 0, 8_000, 250)
    return
  }
  log(`unsupported platform ${PLATFORM}: not sending a quit request`)
}

/** Live main processes of the app, or `null` when the process table is unreadable. */
async function mainProcessCount(target) {
  const table = await processTable()
  return table === null ? null : findMainProcesses(target, table).length
}

/**
 * Is the old main process really gone?
 *
 * `count === 0` is positive proof.  An unreadable table (`null`) is not proof
 * of anything — but once we have asked the app to quit we can still consult the
 * main pid recorded when the plugin loaded.  Without that fallback, a machine
 * whose `ps` / WMI query keeps failing would let the helper kill the shell
 * (Windows forces it down after `QUIT_GRACE_MS`) and then wait out the whole
 * `QUIT_WAIT_MS` before "leaving the app alone": a restart that quits and
 * never comes back.  `alive === undefined` means no pid was recorded, so the
 * wait keeps going as before.
 */
export function mainExited(count, alive) {
  if (count === 0) return true
  if (count === null) return alive === false
  return false
}

/** Liveness of the recorded main pid, or `undefined` when none was recorded. */
export function recordedMainAlive(target) {
  if (!Number.isInteger(target?.mainPid) || target.mainPid <= 0) return undefined
  return pidAlive(target.mainPid)
}

async function launchServicesRegistered(target) {
  if (!IS_MAC || target.appId === undefined || target.appId === null) return false
  const text = await runCapture('/usr/bin/lsappinfo', ['find', `bundleID=${target.appId}`])
  if (text === undefined) return false
  return /ASN:/.test(text)
}

/* ----------------------------------------------------------------- restart */

async function restartDesktop(target, log) {
  // Both predicates count processes; `null` means the table was unreadable.
  // The three comparisons are deliberately different:
  //   - "does an instance already exist"  -> `!== 0`, so an unknown table makes
  //     us assume it does and never launch a second copy;
  //   - "did the new instance appear"     -> `> 0`, so an unknown table is not
  //     accepted as proof and the wait keeps going;
  //   - "did the old instance exit"       -> `mainExited`, which falls back to
  //     the recorded main pid when the table is unreadable, so a restart the
  //     helper itself initiated still completes on such machines.
  const appCount = async () => {
    const table = await processTable()
    return table === null ? null : findAppProcesses(target, table).length
  }

  await requestQuit(target, log)
  const exited = await waitFor(
    async () => mainExited(await mainProcessCount(target), recordedMainAlive(target)),
    QUIT_WAIT_MS,
    500,
  )
  if (!exited) {
    log(
      `main process is still alive ${Math.round(QUIT_WAIT_MS / 1000)}s after the quit request ` +
        '(quit confirmation cancelled?); leaving the app alone',
    )
    return 0
  }
  log('main process exited')

  let settled = await waitFor(async () => (await appCount()) === 0, SETTLE_MS, 250)
  if (IS_MAC) {
    const unregistered = await waitFor(async () => !(await launchServicesRegistered(target)), SETTLE_MS, 250)
    settled = settled && unregistered
  }
  if (!settled) {
    const table = await processTable()
    // Distinguish "still has processes" from "cannot tell": an unreadable
    // table used to log "app still has processes", which points whoever reads
    // the log at the wrong problem.
    const reason =
      table === null
        ? 'cannot confirm the app is down: the process table is unreadable'
        : findAppProcesses(target, table).length > 0
          ? `app still has processes after ${Math.round(SETTLE_MS / 1000)}s`
          : 'the app is not confirmed down yet'
    log(`${reason}; sweeping what is left`)
    const leftovers = table === null ? [] : findAppProcesses(target, table)
    if (leftovers.length > 0) {
      const hostPid = target.hostPid
      if (Number.isInteger(hostPid) && pidAlive(hostPid)) await stopTree(hostPid, log)
      for (const pid of leftovers) if (pidAlive(pid)) signalPid(pid, 'SIGKILL')
      await waitFor(async () => (await appCount()) === 0, 4_000, 250)
    }
  }
  log('app torn down')

  if (PAUSE_MS > 0) {
    log(`pausing ${Math.round(PAUSE_MS / 1000)}s before the first launch`)
    await sleep(PAUSE_MS)
  }

  let attempts = 0
  for (let attempt = 1; attempt <= LAUNCH_TRIES; attempt += 1) {
    attempts = attempt
    // The "is an instance already up" check must not read a snapshot from
    // before the previous attempt died; a stale hit would skip the launch.
    invalidateTableCache()
    const before = await mainProcessCount(target)
    if (before === null) {
      log('cannot check for a running instance: process table unreadable; not launching')
      return 1
    }
    if (before > 0) {
      log('a live DSH instance already exists; nothing to launch')
      return 0
    }
    log(`launch attempt ${attempt}/${LAUNCH_TRIES}`)
    try {
      await launchDesktop(target, log)
    } catch (error) {
      log(`launch attempt ${attempt} failed to start: ${error?.message ?? error}`)
    }
    const appeared = await waitFor(async () => (await mainProcessCount(target)) > 0, LAUNCH_WAIT_MS, 250)
    if (!appeared) {
      log(`no live instance ${Math.round(LAUNCH_WAIT_MS / 1000)}s after attempt ${attempt}`)
    } else if (await confirmAlive(async () => (await mainProcessCount(target)) > 0, CONFIRM_MS)) {
      log(`relaunched ${target.appPath} (attempt ${attempt})`)
      await focusRestoredWindow(target, log)
      return 0
    } else {
      log(`instance came up and exited again (attempt ${attempt})`)
    }
    if (attempt < LAUNCH_TRIES) await sleep(Math.min(3_000, 600 * attempt))
  }

  if (IS_MAC && target.appId !== undefined && target.appId !== null) {
    log('falling back to the bundle identifier')
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      invalidateTableCache()
      const beforeBundle = await mainProcessCount(target)
      if (beforeBundle === null) {
        log('cannot check for a running instance: process table unreadable; not launching')
        return 1
      }
      if (beforeBundle > 0) {
        log('a live DSH instance already exists; nothing to launch')
        return 0
      }
      log(`bundle-id launch attempt ${attempt}/2`)
      try {
        await launchByBundleId(target, log)
      } catch (error) {
        log(`bundle-id launch attempt ${attempt} failed to start: ${error?.message ?? error}`)
      }
      const appeared = await waitFor(async () => (await mainProcessCount(target)) > 0, LAUNCH_WAIT_MS, 250)
      if (appeared && (await confirmAlive(async () => (await mainProcessCount(target)) > 0, CONFIRM_MS))) {
        log(`relaunched ${target.appId} (bundle-id attempt ${attempt})`)
        return 0
      }
      log(`no stable instance after bundle-id attempt ${attempt}`)
    }
  }

  log(
    `relaunch FAILED after ${attempts} attempt(s); open ${target.appPath ?? 'DSH'} manually`,
  )
  return 1
}

/**
 * Working directory for the replacement CLI.  A `cwd` recorded at restart time
 * can be gone by the time the helper relaunches (the user deleted the project
 * directory, or it was a temp dir); spawning into a missing directory fails
 * with ENOENT, so fall back to HOME.
 */
export function resolveWorkingDirectory(cwd, log = () => {}) {
  if (typeof cwd !== 'string' || cwd === '') return undefined
  try {
    if (statSync(cwd).isDirectory()) return cwd
    log(`working directory ${cwd} is gone; relaunching from ${process.env.HOME ?? 'the default directory'}`)
  } catch {
    log(`working directory ${cwd} is unavailable; relaunching from ${process.env.HOME ?? 'the default directory'}`)
  }
  return process.env.HOME !== undefined && process.env.HOME !== '' ? process.env.HOME : undefined
}

/**
 * Full argv for the replacement CLI: node flags recorded at restart time
 * (`execArgv`) first, then the original positional arguments.  The helper runs
 * detached, so nothing of the original invocation survives unless we copy it
 * into the target file.
 */
export function cliSpawnArgs(target) {
  const flags = Array.isArray(target?.execArgv) ? target.execArgv.filter((flag) => typeof flag === 'string' && flag !== '') : []
  const args = Array.isArray(target?.args) ? target.args : []
  return [...flags, ...args]
}

async function restartCli(target, log) {
  const hostPid = target.hostPid
  if (Number.isInteger(hostPid) && hostPid > 0) {
    await stopTree(hostPid, log)
    await waitFor(async () => !pidAlive(hostPid), PROCESS_WAIT_MS, POLL_MS)
  }
  await sleep(400)

  const cwd = resolveWorkingDirectory(target.cwd, log)
  for (let attempt = 1; attempt <= LAUNCH_TRIES; attempt += 1) {
    log(`launch attempt ${attempt}/${LAUNCH_TRIES}`)
    let child
    try {
      child = spawn(target.appPath, cliSpawnArgs(target), {
        detached: true,
        stdio: 'ignore',
        cwd,
        env: relaunchEnvironment('cli'),
        windowsHide: false,
      })
      await onceSpawned(child)
    } catch (error) {
      log(`launch attempt ${attempt} failed: ${error?.message ?? error}`)
      await sleep(600)
      continue
    }
    const pid = child.pid
    child.unref()
    log(`relaunched DSH as pid ${pid}`)
    if (await confirmAlive(async () => pidAlive(pid), CONFIRM_MS)) return 0
    log(`new instance exited within ${Math.round(CONFIRM_MS / 1000)}s (attempt ${attempt})`)
    await sleep(600)
  }
  log('relaunch FAILED; start DSH again manually')
  return 1
}

/* ------------------------------------------------------------ window focus */

const ENSURE_VISIBLE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$pidToFind = [int]$env:DSH_RESTART_WINDOW_PID
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $pidToFind)
$window = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
if ($null -eq $window) { exit 3 }
$pattern = $null
if (-not $window.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$pattern)) { exit 4 }
$pattern.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Normal)
try { $window.SetFocus() } catch { }
exit 0
`

async function focusRestoredWindow(target, log) {
  if (!IS_WINDOWS) return
  try {
    const table = await processTable()
    if (table === null) {
      log('window restore skipped: process table unreadable')
      return
    }
    const mains = findMainProcesses(target, table)
    const pid = mains[0]
    if (pid === undefined) return
    const deadline = Date.now() + WINDOW_VISIBLE_TIMEOUT_MS
    while (Date.now() < deadline) {
      const code = await new Promise((resolve) => {
        const child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            ENSURE_VISIBLE_SCRIPT,
          ],
          {
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, DSH_RESTART_WINDOW_PID: String(pid) },
          },
        )
        child.once('close', (value) => resolve(value ?? 1))
        child.once('error', () => resolve(1))
      })
      if (code === 0) {
        log(`restored and focused the window of pid ${pid}`)
        return
      }
      // The script only ever exits 0 (focused), 3 (no window yet), 4 (window
      // exists but exposes no WindowPattern) or 1 (PowerShell error).  Poll on
      // 3 and 1; give up on 4, which retrying cannot fix.
      if (code === 4) return
      await sleep(1_000)
    }
    log('could not restore the app window; continuing anyway')
  } catch (error) {
    log(`window restore unavailable: ${error?.message ?? error}`)
  }
}

/* ---------------------------------------------------------------- run entry */

export async function runHelper(targetPath) {
  let target
  try {
    target = JSON.parse(readFileSync(targetPath, 'utf8'))
  } catch (error) {
    process.stderr.write(`dsh-restart helper: cannot read target ${targetPath}: ${error?.message ?? error}\n`)
    try { rmSync(targetPath, { force: true }) } catch {}
    return 1
  }
  if (target === null || typeof target !== 'object') {
    process.stderr.write(`dsh-restart helper: target ${targetPath} is not an object\n`)
    try { rmSync(targetPath, { force: true }) } catch {}
    return 1
  }
  const log = createLogger(target.logPath)
  // 目标文件由宿主写入，但畸形目标（未知 mode / hostPid 非整数）必须显式拒绝，
  // 不能静默落进 restartDesktop 里做危险动作。
  if (target.mode !== 'desktop' && target.mode !== 'cli') {
    log(`invalid target mode ${JSON.stringify(target.mode)}; refusing to restart`)
    try { rmSync(targetPath, { force: true }) } catch {}
    return 1
  }
  if (!Number.isInteger(target.hostPid)) {
    log(`invalid target hostPid ${JSON.stringify(target.hostPid)}; refusing to restart`)
    try { rmSync(targetPath, { force: true }) } catch {}
    return 1
  }
  if (target.mode === 'cli' && !Array.isArray(target.args)) {
    log('invalid target: cli mode requires args array; refusing to restart')
    try { rmSync(targetPath, { force: true }) } catch {}
    return 1
  }
  try {
    log(
      `helper start pid=${process.pid} mode=${target.mode} platform=${PLATFORM} ` +
        `hostPid=${target.hostPid ?? '-'} mainPid=${target.mainPid ?? '-'} app=${target.appPath}`,
    )
    if (target.dryRun === true) {
      log('dry run: no process will be stopped and nothing will be launched')
      return 0
    }
    if (!SUPPORTED_PLATFORMS.has(PLATFORM)) {
      log(`unsupported platform ${PLATFORM}: refusing to restart; supported: ${[...SUPPORTED_PLATFORMS].join(', ')}`)
      return 1
    }
    await sleep(Number.isFinite(target.delayMs) ? target.delayMs : DEFAULT_DELAY_MS)
    if (target.mode === 'cli') return await restartCli(target, log)
    return await restartDesktop(target, log)
  } catch (error) {
    log(`helper failed: ${error?.stack ?? error}`)
    return 1
  } finally {
    try {
      rmSync(targetPath, { force: true })
    } catch {}
  }
}

export function defaultLogPath(directory = join(tmpdir(), 'dsh-restart'), stamp = Date.now()) {
  // 目录由调用方传入：host 侧持有 HELPER_DIRECTORY 这一份唯一定义，
  // 这里不再复制第二份目录字面量（此前只有测试用到默认值）。
  return join(directory, `restart-${stamp}.log`)
}

function isDirectRun() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = fileURLToPath(import.meta.url)
  if (entry === self) return true
  // macOS reports /var/... in argv but resolves the entry to /private/var/...,
  // so a plain string comparison silently turns the helper into a no-op.
  try {
    return realpathSync(entry) === realpathSync(self)
  } catch {
    return false
  }
}

if (isDirectRun()) {
  const targetPath = process.argv[2]
  if (targetPath === undefined) {
    process.stderr.write('usage: node restart.mjs <target.json>\n')
    process.exit(2)
  }
  runHelper(targetPath).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`dsh-restart helper: ${error?.stack ?? error}\n`)
      process.exit(1)
    },
  )
}
