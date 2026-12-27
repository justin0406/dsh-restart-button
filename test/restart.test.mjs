// Unit tests for the pure parts of restart.mjs: process-table parsing, tree
// ordering, relaunch environments and app-process matching. These functions are
// what makes the helper platform neutral, so they run on any host.
import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const restart = await import(new URL('../restart.mjs', import.meta.url).href)

/* ------------------------------------------------------------ posix tables */

const posix = restart.parsePosixProcessTable(
  [
    '    1     0 /sbin/launchd',
    '  4000     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '  4242  4000 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /x/index.js',
    '  4300  4242 /Applications/DeepSeek Harness.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper',
    '  5000  4000 -psn_0_12345',
    'garbage line without pids',
  ].join('\n'),
)
assert.equal(posix.size, 5)
assert.deepEqual(posix.get(4000), {
  ppid: 1,
  args: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
})
assert.equal(posix.get(4242).ppid, 4000)
assert.match(posix.get(4300).args, /Frameworks\/Helper\.app/u)
console.log('ok: posix process table parsing')

/* ---------------------------------------------------------- windows tables */

const windows = restart.parseWindowsProcessTable(
  JSON.stringify([
    { ProcessId: 100, ParentProcessId: 4, ExecutablePath: 'C:\\App\\DSH.exe', CommandLine: '"C:\\App\\DSH.exe"' },
    { ProcessId: 200, ParentProcessId: 100, ExecutablePath: 'C:\\App\\DSH.exe', CommandLine: '"C:\\App\\DSH.exe" --expose-internals host.js' },
  ]),
)
assert.equal(windows.size, 2)
assert.equal(windows.get(200).ppid, 100)
assert.equal(windows.get(100).executable, 'C:\\App\\DSH.exe')
assert.equal(windows.get(200).args, '"C:\\App\\DSH.exe" --expose-internals host.js')

// PowerShell emits a bare object when a single process matches.
const windowsSingle = restart.parseWindowsProcessTable(
  JSON.stringify({ ProcessId: 7, ParentProcessId: 1, ExecutablePath: 'C:\\App\\DSH.exe' }),
)
assert.equal(windowsSingle.size, 1)
assert.equal(windowsSingle.get(7).executable, 'C:\\App\\DSH.exe')

// Broken output must degrade to an empty table instead of throwing.
assert.equal(restart.parseWindowsProcessTable('not json').size, 0)
assert.equal(restart.parseWindowsProcessTable('').size, 0)
console.log('ok: windows process table parsing (array, single object, garbage)')

/* -------------------------------------------------- unreadable process table */

// A table that could not be read is *unknown*, never empty: callers use `null`
// to keep waiting instead of concluding that the app is gone. `ps` is invoked
// with a bogus flag so the query really fails.
const realRunCapture = restart.runCapture
assert.equal(typeof realRunCapture, 'function')

// A capture that overflows must fail instead of being truncated into
// unparseable JSON that then reads as "no processes at all".
const overflow = await restart.runCapture(
  process.execPath,
  ['-e', "process.stdout.write('x'.repeat(20 * 1024 * 1024))"],
  20_000,
)
assert.equal(overflow, undefined, 'an oversized capture must fail, not truncate')

// A command that exits non-zero (or is missing) also yields undefined, which
// processTable turns into null.
const failed = await restart.runCapture('/nonexistent/binary-for-dsh-restart-test', [])
assert.equal(failed, undefined, 'a failing command must not be reported as empty output')
console.log('ok: an oversized or failing capture reports unknown, not empty')

// processTable maps every unusable capture to null rather than an empty map.
assert.equal(await restart.processTable('darwin', async () => undefined), null, 'a failed query is unknown')
assert.equal(await restart.processTable('darwin', async () => ''), null, 'unparseable output is unknown')
assert.equal(await restart.processTable('win32', async () => 'not json'), null, 'broken JSON is unknown')
const usable = await restart.processTable('darwin', async () => '  1   0 /sbin/launchd\n')
assert.equal(usable.size, 1, 'a usable table is returned as-is')
console.log('ok: processTable reports null for every unusable capture')

/* -------------------------------------------------------- descendants order */

const tree = new Map([
  [4000, { ppid: 1, args: 'main' }],
  [4242, { ppid: 4000, args: 'host' }],
  [4300, { ppid: 4242, args: 'helper' }],
  [4400, { ppid: 4242, args: 'worker' }],
  [9999, { ppid: 1, args: 'other' }],
])
const order = restart.descendantOrder(tree, 4000, -1)
assert.deepEqual(order, [4300, 4400, 4242, 4000], 'children must come before their parents')
const excluded = restart.descendantOrder(tree, 4000, 4242)
assert.equal(excluded.includes(4242), false, 'the helper itself must be excluded')
assert.equal(excluded.includes(9999), false, 'unrelated processes must be excluded')
assert.deepEqual(restart.descendantOrder(tree, 4242, -1), [4300, 4400, 4242])
console.log('ok: descendant ordering is bottom-up and self-excluding')

/* ------------------------------------------------------------- environments */

const inherited = {
  HOME: '/Users/me',
  USER: 'me',
  LOGNAME: 'me',
  SHELL: '/bin/zsh',
  TMPDIR: '/var/folders/tmp',
  LANG: 'zh_CN.UTF-8',
  PATH: '/usr/local/bin:/usr/bin',
  ELECTRON_RUN_AS_NODE: '1',
  DSH_DESKTOP_NODE_EXECUTABLE: '/app/DeepSeek Harness',
  NODE_OPTIONS: '--inspect',
  NODE_REPL_EXTERNAL_MODULE: '/x',
  DSH_RESTART_CONFIRM_MS: '1500',
  SECRET: 'do-not-copy',
}

const desktopEnv = restart.relaunchEnvironment('desktop', inherited)
assert.equal('ELECTRON_RUN_AS_NODE' in desktopEnv, false, 'desktop relaunch must not inherit node mode')
assert.equal('DSH_DESKTOP_NODE_EXECUTABLE' in desktopEnv, false)
assert.equal('NODE_OPTIONS' in desktopEnv, false)
assert.equal('NODE_REPL_EXTERNAL_MODULE' in desktopEnv, false)
assert.equal(desktopEnv.HOME, '/Users/me')

const cliEnv = restart.relaunchEnvironment('cli', inherited)
assert.equal(cliEnv.ELECTRON_RUN_AS_NODE, '1', 'cli relaunch keeps the carrier environment')
assert.equal('NODE_OPTIONS' in cliEnv, false, 'dev flags must not leak into the replacement')

const clean = restart.cleanLaunchEnvironment(inherited)
assert.deepEqual(Object.keys(clean).sort(), [
  'DSH_RESTART_CONFIRM_MS',
  'HOME',
  'LANG',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'USER',
])
assert.equal(clean.PATH, '/usr/bin:/bin:/usr/sbin:/sbin')
assert.equal(clean.DSH_RESTART_CONFIRM_MS, '1500', 'test knobs pass through')
assert.equal('SECRET' in clean, false, 'unrelated variables are dropped')
console.log('ok: relaunch and LaunchServices environments are sanitised')

/* ------------------------------------------------------------- app matching */

assert.equal(restart.appRootPrefix('/Applications/DeepSeek Harness.app', 'darwin'), '/Applications/DeepSeek Harness.app/Contents/')
assert.equal(restart.appRootPrefix('/Applications/DeepSeek Harness.app/', 'darwin'), '/Applications/DeepSeek Harness.app/Contents/')
assert.equal(restart.appRootPrefix('C:\\App\\DSH.exe', 'win32'), 'C:\\App\\')

// Regression: the prefix must include a trailing separator so sibling
// directories are not matched (e.g. DSH-old vs DSH).
assert.equal(restart.appRootPrefix('C:\\App\\DSH.exe', 'win32'), 'C:\\App\\')
const siblingTable = new Map([
  [100, { ppid: 1, args: '', executable: 'C:\\App\\DSH.exe' }],
  [200, { ppid: 1, args: '', executable: 'C:\\App-old\\unrelated.exe' }],
])
const siblingTarget = { appPath: 'C:\\App\\DSH.exe', mainBinary: 'C:\\App\\DSH.exe' }
const siblingFound = restart.findAppProcesses(siblingTarget, siblingTable, 'win32')
assert.deepEqual(siblingFound, [100])
console.log('ok: app prefix has a boundary; sibling directories are excluded')
console.log('ok: app root prefixes per platform')

const macTarget = {
  appPath: '/Applications/DeepSeek Harness.app',
  mainBinary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
}

const macTable = new Map([
  [4000, { ppid: 1, args: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' }],
  [4001, { ppid: 1, args: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness -psn_0_55' }],
  [4242, { ppid: 4000, args: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /x/host.js' }],
  [4300, { ppid: 4242, args: '/Applications/DeepSeek Harness.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper' }],
  [5000, { ppid: 1, args: '/usr/bin/some-other-tool' }],
])

// The fixtures below are macOS shaped, so pin the platform: without it the
// matcher falls back to the platform the suite happens to run on.
const macMains = restart.findMainProcesses(macTarget, macTable, 'darwin')
assert.deepEqual(macMains, [4000, 4001], 'only bare/psn launches count as the app main process')

const macApp = restart.findAppProcesses(macTarget, macTable, 'darwin')
assert.deepEqual(macApp, [4000, 4001, 4242, 4300], 'every process under the bundle belongs to the app')
console.log('ok: macOS main/app process matching')

const winTarget = { appPath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe' }
const winTable = new Map([
  [100, { ppid: 4, executable: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe', args: '' }],
  [200, { ppid: 100, executable: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe', args: '--expose-internals host.js' }],
  [300, { ppid: 100, executable: 'C:\\Program Files\\DeepSeek Harness\\resources\\helper.exe', args: '' }],
  [400, { ppid: 4, executable: 'C:\\Windows\\explorer.exe', args: '' }],
])
assert.deepEqual(restart.findMainProcesses(winTarget, winTable, 'win32'), [100, 200])
assert.deepEqual(restart.findAppProcesses(winTarget, winTable, 'win32'), [100, 200, 300])
console.log('ok: windows main/app process matching')

/* ------------------------------------------------------------------- logger */

const directory = mkdtempSync(join(tmpdir(), 'dsh-restart-test-'))
try {
  const logPath = restart.defaultLogPath(join(tmpdir(), 'dsh-restart'), 1234)
  assert.match(logPath, /dsh-restart[/\\]restart-1234\.log$/u)
  const write = restart.createLogger(join(directory, 'restart.log'))
  write('hello')
  write('world')
  const text = readFileSync(join(directory, 'restart.log'), 'utf8')
  assert.match(text, /hello/u)
  assert.match(text, /world/u)
  assert.match(text, /^\[\d{4}-\d{2}-\d{2}T/u)
  console.log('ok: logger writes timestamped lines')

  // A missing directory falls back to stderr instead of throwing.
  const fallback = restart.createLogger(join(directory, 'missing', 'nested', 'restart.log'))
  const original = process.stderr.write
  let captured = ''
  process.stderr.write = (chunk) => {
    captured += String(chunk)
    return true
  }
  try {
    fallback('fallback line')
  } finally {
    process.stderr.write = original
  }
  assert.match(captured, /fallback line/u)
  console.log('ok: logger falls back to stderr')
} finally {
  rmSync(directory, { recursive: true, force: true })
}

/* ------------------------------------------------- windows quit hardening */

// DR-6: platform is injected, so the Windows paths are exercised behaviourally
// on every host with a fake process table, capture and virtual clock.

// 2.2.1: the helper is spawned by the very host it has to kill, so taskkill /T
// would take the helper down midway through a Windows restart. Leaves are
// killed one by one with /F; `/T` must never be used.
{
  const calls = []
  const table = new Map([
    [100, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
    [200, { ppid: 100, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
    [300, { ppid: 200, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
  ])
  const target = { appPath: 'C:\\Apps\\DSH\\DSH.exe' }
  const stopped = await restart.stopTree(100, () => {}, {
    platform: 'win32',
    capture: async (command, args) => {
      calls.push([command, ...args])
      return ''
    },
    processTable: async () => table,
    verify: (row) => restart.matchesDshIdentity(target, row, 'win32'),
  })
  assert.deepEqual(stopped, [300, 200, 100], 'descendants are reported leaves-first, root last')
  assert.deepEqual(calls.slice(0, 3), [
    ['taskkill', '/PID', '300', '/F'],
    ['taskkill', '/PID', '200', '/F'],
    ['taskkill', '/PID', '100', '/F'],
  ])
  assert.ok(calls.every((call) => !call.includes('/T')), 'no taskkill /T anywhere in the helper path')
  console.log('ok: Windows tree kill uses per-pid taskkill without /T (behaviour)')
}

// A window close only hides DSH to the tray on Windows, so after the polite
// close the helper waits QUIT_GRACE_MS and then forces the desktop shell down
// before the host tree (2.3.1: shell first so no recovery dialog flashes).
{
  const calls = []
  const logs = []
  let clock = 0
  const alive = new Set([100, 555, 556])
  const rows = new Map([
    [100, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
    [555, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '--expose-internals host.js' }],
    [556, { ppid: 555, executable: 'C:\\Apps\\DSH\\worker.exe', args: 'worker' }],
  ])
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    isAlive: (pid) => alive.has(pid),
    kill: (pid) => {
      alive.delete(pid)
    },
    processTable: async () => {
      const current = new Map()
      for (const [pid, row] of rows) if (alive.has(pid)) current.set(pid, row)
      return current
    },
    capture: async (command, args) => {
      calls.push({ command, args: [...args], at: clock })
      if (command === 'taskkill' && args[0] === '/PID' && args[2] === '/F') alive.delete(Number(args[1]))
      return ''
    },
    quitGraceMs: 8_000,
  }
  const target = { mainPid: 100, hostPid: 555, appPath: 'C:\\Apps\\DSH\\DSH.exe' }
  await restart.requestQuit(target, (line) => logs.push(line), rt)
  const polite = calls.find((c) => c.command === 'taskkill' && c.args.length === 2)
  const forced = calls.filter((c) => c.command === 'taskkill' && c.args[2] === '/F')
  const shellKill = calls.find((c) => c.args[0] === '/PID' && c.args[1] === '100' && c.args[2] === '/F')
  const hostKill = calls.find((c) => c.args[0] === '/PID' && c.args[1] === '555' && c.args[2] === '/F')
  assert.ok(polite, 'polite close (taskkill /PID without /F) is sent first')
  assert.deepEqual(polite.args, ['/PID', '100'])
  assert.equal(polite.at, 0)
  assert.ok(shellKill && shellKill.at >= 8_000, 'forced teardown waits for QUIT_GRACE_MS')
  assert.ok(hostKill && calls.indexOf(shellKill) < calls.indexOf(hostKill), 'shell is killed before the host tree')
  assert.ok(forced.every((c) => !c.args.includes('/T')), 'forced teardown never uses /T')
  assert.ok(logs.some((line) => line.includes('asking 100 to close politely')))
  assert.ok(logs.some((line) => line.includes('DSH hides to the tray instead of quitting')))
  assert.ok(logs.some((line) => line.includes('stopping desktop shell process 100 before its host')))
  assert.equal(alive.size, 0, 'shell, host and worker are all gone')
  console.log('ok: Windows quit path escalates after QUIT_GRACE_MS, shell before host (behaviour)')
}

// A polite close the app honours must not escalate to a forced kill.
{
  const calls = []
  const logs = []
  let clock = 0
  const alive = new Set([100])
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    isAlive: (pid) => alive.has(pid),
    processTable: async () =>
      alive.has(100)
        ? new Map([[100, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }]])
        : new Map(),
    capture: async (command, args) => {
      calls.push([command, ...args])
      if (command === 'taskkill' && args.length === 2) alive.delete(100)
      return ''
    },
    quitGraceMs: 8_000,
  }
  await restart.requestQuit({ mainPid: 100, hostPid: 0, appPath: 'C:\\Apps\\DSH\\DSH.exe' }, (line) => logs.push(line), rt)
  assert.deepEqual(calls, [['taskkill', '/PID', '100']])
  assert.ok(logs.some((line) => line.includes('main process exited after the close request')))
  console.log('ok: Windows quit path stops at the polite close when the app exits')
}

/* -------------------------------------------------- Windows fast path (DR-12) */

// Descendant taskkills run concurrently, and the root (host) only after them.
// A serial implementation would await the first capture forever here.
{
  const calls = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('taskkill calls ran serially (DR-12)')), 1_000)
  })
  const table = new Map([
    [100, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
    [200, { ppid: 100, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
    [300, { ppid: 100, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
    [400, { ppid: 100, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }],
  ])
  let stopped
  try {
    stopped = await Promise.race([
      restart.stopTree(100, () => {}, {
        platform: 'win32',
        processTable: async () => table,
        capture: (command, args) => {
          calls.push([command, ...args])
          if (calls.length === 3) release()
          return gate
        },
      }),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
  assert.deepEqual(stopped, [200, 300, 400, 100], 'descendants are reported leaves-first, root last')
  assert.deepEqual(calls, [
    ['taskkill', '/PID', '200', '/F'],
    ['taskkill', '/PID', '300', '/F'],
    ['taskkill', '/PID', '400', '/F'],
    ['taskkill', '/PID', '100', '/F'],
  ], 'leaf taskkills start together and the root is stopped after all of them')
  console.log('ok: Windows descendant taskkills run concurrently, root last, never /T (DR-12)')
}

// recordedProcessesGone: needs both recorded pids; one survivor means "not gone".
{
  const target = { mainPid: 100, hostPid: 555 }
  assert.equal(restart.recordedProcessesGone({}, () => true), null, 'no pids recorded → unknown')
  assert.equal(restart.recordedProcessesGone({ mainPid: 100 }, () => true), null, 'only mainPid recorded → fall back to table')
  assert.equal(restart.recordedProcessesGone({ mainPid: 100, hostPid: 0 }, () => true), null)
  assert.equal(restart.recordedProcessesGone({ mainPid: 0, hostPid: 555 }, () => true), null)
  assert.equal(restart.recordedProcessesGone({ mainPid: '100', hostPid: 555 }, () => true), null)
  assert.equal(restart.recordedProcessesGone(target, (pid) => pid === 100), false, 'shell alive → not gone')
  assert.equal(restart.recordedProcessesGone(target, (pid) => pid === 555), false, 'host alive → not gone')
  assert.equal(restart.recordedProcessesGone(target, () => false), true, 'both gone → exited')
  assert.equal(restart.recordedProcessesGone({ mainPid: 100, hostPid: 100 }, () => false), true)
  console.log('ok: recordedProcessesGone treats recorded shell+host pids as the Windows liveness probe')
}

// Polite close on Windows: the quit-grace wait probes the recorded pids
// without reading the PowerShell/CIM process table at all.
{
  const calls = []
  const logs = []
  let clock = 0
  let tableReads = 0
  const alive = new Set([100, 555])
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    isAlive: (pid) => alive.has(pid),
    processTable: async () => {
      tableReads += 1
      return new Map()
    },
    capture: async (command, args) => {
      calls.push([command, ...args])
      if (command === 'taskkill' && args.length === 2) {
        alive.delete(100)
        alive.delete(555)
      }
      return ''
    },
    quitGraceMs: 8_000,
  }
  await restart.requestQuit({ mainPid: 100, hostPid: 555, appPath: 'C:\\Apps\\DSH\\DSH.exe' }, (line) => logs.push(line), rt)
  assert.deepEqual(calls, [['taskkill', '/PID', '100']])
  assert.equal(tableReads, 0, 'the polite wait must not read the process table')
  assert.ok(logs.some((line) => line.includes('main process exited after the close request')))
  console.log('ok: Windows polite-close wait uses recorded pid liveness, not the process table (DR-12)')
}

// Both the shell and the host have to disappear before the polite wait ends.
{
  let clock = 0
  let tableReads = 0
  const deadAt = new Map([
    [100, 250],
    [555, 1000],
  ])
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    isAlive: (pid) => clock < (deadAt.get(pid) ?? 0),
    processTable: async () => {
      tableReads += 1
      return new Map()
    },
    capture: async () => '',
    quitGraceMs: 8_000,
  }
  await restart.requestQuit({ mainPid: 100, hostPid: 555, appPath: 'C:\\Apps\\DSH\\DSH.exe' }, () => {}, rt)
  assert.equal(tableReads, 0)
  assert.equal(clock, 1_000, 'still waiting while the host pid is alive, exits right when it dies')
  console.log('ok: Windows polite wait requires both shell and host pids to be gone (DR-12)')
}

// Full Windows desktop restart: polite close → grace → shell first → host tree
// (leaves concurrent) → exit wait via recorded pids → settle → launch → confirm.
// Every process-table read happens only after the grace period: the 8 s wait
// costs zero PowerShell+CIM spawns.
{
  const logs = []
  const events = []
  const tableReadsAt = []
  let clock = 0
  const alive = new Set([100, 555, 556])
  let launched = false
  const appPath = 'C:\\Apps\\DSH\\DSH.exe'
  const appRow = { ppid: 4, executable: appPath, args: '' }
  const workerRow = { ppid: 555, executable: 'C:\\Apps\\DSH\\resources\\worker.exe', args: 'worker' }
  const fakeChild = {
    once: (event, cb) => {
      if (event === 'spawn') queueMicrotask(cb)
    },
    unref: () => {},
  }
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    isAlive: (pid) => alive.has(pid),
    processTable: async () => {
      tableReadsAt.push(clock)
      const table = new Map()
      for (const pid of alive) {
        if (pid === 100 || pid === 555) table.set(pid, appRow)
        else if (pid === 556) table.set(pid, workerRow)
      }
      if (launched) table.set(700, appRow)
      return table
    },
    capture: async (command, args) => {
      events.push({ command, args: [...args], at: clock })
      if (command === 'taskkill' && args[0] === '/PID' && args[2] === '/F') alive.delete(Number(args[1]))
      return ''
    },
    spawn: () => {
      launched = true
      alive.add(700)
      return fakeChild
    },
    ensureVisible: async () => 0,
    env: {},
    quitGraceMs: 8_000,
    quitWaitMs: 5_000,
    settleMs: 2_000,
    pauseMs: 0,
    launchWaitMs: 1_000,
    launchTries: 2,
    confirmMs: 500,
    windowVisibleTimeoutMs: 5_000,
  }
  const target = { mode: 'desktop', appPath, appId: null, mainPid: 100, hostPid: 555 }
  const code = await restart.restartDesktop(target, (line) => logs.push(line), rt)
  assert.equal(code, 0, `restart must succeed:\n${logs.join('\n')}`)
  assert.deepEqual(events.map((e) => e.args), [
    ['/PID', '100'],
    ['/PID', '100', '/F'],
    ['/PID', '556', '/F'],
    ['/PID', '555', '/F'],
  ], 'polite close → shell /F → worker /F → host /F')
  assert.ok(events.every((e) => !e.args.includes('/T')), 'no taskkill /T anywhere')
  const shellEvent = events.find((e) => e.args[1] === '100' && e.args[2] === '/F')
  const hostEvent = events.find((e) => e.args[1] === '555' && e.args[2] === '/F')
  assert.ok(shellEvent && hostEvent && events.indexOf(shellEvent) < events.indexOf(hostEvent), 'shell is killed before its host')
  assert.equal(shellEvent.at, 8_000, 'forced teardown starts after QUIT_GRACE_MS')
  assert.ok(tableReadsAt.length > 0)
  assert.ok(
    tableReadsAt.every((at) => at >= 8_000),
    `no process-table reads during the polite wait (reads at ${tableReadsAt.join(',')})`,
  )
  assert.ok(logs.some((line) => line.includes('relaunched C:\\Apps\\DSH\\DSH.exe')))
  assert.ok(logs.some((line) => line.includes('restored and focused the window of pid 700')))
  console.log('ok: Windows desktop restart uses pid liveness during waits; table only at decision points (DR-12)')
}

// Window restore: keep polling on exit code 3 (window not there yet), succeed
// on 0, and give up immediately on 4 (no WindowPattern).
{
  const logs = []
  let clock = 0
  const codes = [3, 3, 0]
  const table = new Map([[100, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }]])
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    processTable: async () => table,
    ensureVisible: async (pid) => {
      assert.equal(pid, 100)
      return codes.shift()
    },
    windowVisibleTimeoutMs: 90_000,
  }
  await restart.focusRestoredWindow({ appPath: 'C:\\Apps\\DSH\\DSH.exe' }, (line) => logs.push(line), rt)
  assert.deepEqual(codes, [], 'code 3 keeps polling until the window appears (code 0)')
  assert.equal(clock, 2_000, 'two 1s polls between code 3 and code 0')
  assert.ok(logs.some((line) => line.includes('restored and focused the window of pid 100')))
  console.log('ok: window restore keeps polling on exit code 3 and succeeds on 0 (behaviour)')
}
{
  const logs = []
  let clock = 0
  let calls = 0
  const table = new Map([[100, { ppid: 4, executable: 'C:\\Apps\\DSH\\DSH.exe', args: '' }]])
  const rt = {
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    processTable: async () => table,
    ensureVisible: async () => {
      calls += 1
      return 4
    },
    windowVisibleTimeoutMs: 90_000,
  }
  await restart.focusRestoredWindow({ appPath: 'C:\\Apps\\DSH\\DSH.exe' }, (line) => logs.push(line), rt)
  assert.equal(calls, 1, 'exit code 4 (no WindowPattern) must stop retrying immediately')
  assert.equal(clock, 0, 'no polling delay after giving up on code 4')
  assert.equal(logs.some((line) => line.includes('restored and focused')), false)
  console.log('ok: window restore gives up immediately on exit code 4 (behaviour)')
}

// attemptLaunch drives the shared launch loop: retry after an instance comes
// up and dies, and never launch when the process table is unreadable.
{
  const logs = []
  let clock = 0
  let live = false
  let diesAt = null
  const target = {
    appPath: '/Applications/DeepSeek Harness.app',
    mainBinary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  }
  const row = { ppid: 1, args: target.mainBinary }
  const rt = {
    platform: 'darwin',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      if (diesAt !== null && clock >= diesAt) live = false
    },
    processTable: async () => (live ? new Map([[4000, row]]) : new Map()),
    launchWaitMs: 100,
    confirmMs: 600,
  }
  const launches = []
  const outcome = await restart.attemptLaunch({
    target,
    log: (line) => logs.push(line),
    rt,
    times: 2,
    launcher: () => {
      launches.push(clock)
      live = true
      diesAt = launches.length === 1 ? clock + 300 : null
    },
    notAppearedLog: (attempt) => `no live instance after attempt ${attempt}`,
    diedLog: (attempt) => `instance came up and exited again (attempt ${attempt})`,
    successLog: (attempt) => `relaunched ${target.appPath} (attempt ${attempt})`,
    retryDelayMs: 3_000,
  })
  assert.equal(outcome.outcome, 'launched')
  assert.equal(outcome.attempts, 2)
  assert.equal(launches.length, 2, 'first attempt came up and died; second stayed alive')
  assert.ok(logs.includes('instance came up and exited again (attempt 1)'))
  assert.ok(logs.includes(`relaunched ${target.appPath} (attempt 2)`))
  console.log('ok: attemptLaunch retries after an instance dies and returns launched (behaviour)')
}
{
  const logs = []
  let launched = 0
  const outcome = await restart.attemptLaunch({
    target: { appPath: 'C:\\Apps\\DSH\\DSH.exe' },
    log: (line) => logs.push(line),
    rt: { platform: 'win32', processTable: async () => null },
    times: 2,
    launcher: () => {
      launched += 1
    },
    notAppearedLog: () => 'x',
    diedLog: () => 'x',
    successLog: () => 'x',
  })
  assert.equal(outcome.outcome, 'unreadable')
  assert.equal(launched, 0, 'an unreadable process table must never launch')
  assert.ok(logs.some((line) => line.includes('process table unreadable; not launching')))
  console.log('ok: attemptLaunch refuses to launch when the process table is unreadable')
}

/* ------------------------------------------------- process identity (DR-3) */

const darwinTarget = {
  appPath: '/Applications/DeepSeek Harness.app',
  mainBinary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
}
assert.equal(restart.matchesDshIdentity(darwinTarget, { args: darwinTarget.mainBinary }, 'darwin'), true)
assert.equal(
  restart.matchesDshIdentity(
    darwinTarget,
    { args: `${darwinTarget.mainBinary} --expose-internals /app/@deepseek-ai/dsh-desktop-host/lib/index.js` },
    'darwin',
  ),
  true,
)
assert.equal(restart.matchesDshIdentity(darwinTarget, { args: '/usr/bin/curl http://example.com' }, 'darwin'), false)
assert.equal(
  restart.matchesDshIdentity(darwinTarget, { args: '/usr/bin/DeepSeek Harness Helper' }, 'darwin'),
  false,
  'a binary outside the bundle with a similar name is not the main binary',
)
assert.equal(
  restart.matchesDshIdentity(
    { appPath: '/usr/local/bin/node' },
    { args: '/usr/local/bin/node /opt/dsh/node_modules/@deepseek-ai/dsh/lib/cli.js web' },
    'darwin',
  ),
  true,
  'CLI carrier is recognised by the @deepseek-ai/dsh package entry',
)
assert.equal(
  restart.matchesDshIdentity({ appPath: '/usr/local/bin/node' }, { args: '/usr/local/bin/node /home/x/other.js' }, 'darwin'),
  false,
)
assert.equal(
  restart.matchesDshIdentity({ appPath: '/usr/local/bin/dsh' }, { args: '/usr/local/bin/dsh web' }, 'darwin'),
  true,
)
assert.equal(restart.matchesDshIdentity(darwinTarget, undefined, 'darwin'), false)
assert.equal(restart.matchesDshIdentity(darwinTarget, { args: '' }, 'darwin'), false)
const winIdentityTarget = { appPath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe' }
assert.equal(
  restart.matchesDshIdentity(winIdentityTarget, { executable: 'c:\\program files\\deepseek harness\\deepseek harness.exe' }, 'win32'),
  true,
)
assert.equal(restart.matchesDshIdentity(winIdentityTarget, { executable: 'C:\\Windows\\notepad.exe' }, 'win32'), false)
assert.equal(restart.matchesDshIdentity(winIdentityTarget, { executable: '' }, 'win32'), false)
console.log('ok: process identity matcher recognises DSH carriers and rejects unrelated processes')

// A recycled pid (now an unrelated process) must never be signalled.
{
  const kills = []
  const logs = []
  const table = new Map([
    [4242, { ppid: 1, args: '/usr/bin/unrelated-daemon --serve' }],
    [4243, { ppid: 4242, args: '/usr/bin/unrelated-daemon worker' }],
  ])
  const stopped = await restart.stopTree(4242, (line) => logs.push(line), {
    platform: 'darwin',
    processTable: async () => table,
    kill: (pid, signal) => kills.push([pid, signal]),
    isAlive: () => true,
    verify: (row) => restart.matchesDshIdentity(darwinTarget, row, 'darwin'),
  })
  assert.deepEqual(stopped, [])
  assert.deepEqual(kills, [], 'a recycled pid must never be signalled')
  assert.ok(logs.includes('pid 4242 no longer is DSH; skipping'))
  console.log('ok: stopTree skips a recycled pid whose identity no longer matches')
}

// A verified DSH tree is still stopped leaves-first.
{
  const kills = []
  let clock = 0
  const alive = new Set([4242, 4300])
  const rows = new Map([
    [4242, { ppid: 1, args: `${darwinTarget.mainBinary} --expose-internals /x/@deepseek-ai/dsh-desktop-host/lib/index.js` }],
    [4300, { ppid: 4242, args: `${darwinTarget.appPath}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper` }],
  ])
  const stopped = await restart.stopTree(4242, () => {}, {
    platform: 'darwin',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    processTable: async () => {
      const current = new Map()
      for (const [pid, row] of rows) if (alive.has(pid)) current.set(pid, row)
      return current.size === 0 ? null : current
    },
    kill: (pid, signal) => {
      kills.push([pid, signal])
      if (signal === 'SIGTERM') alive.delete(pid)
    },
    isAlive: (pid) => alive.has(pid),
    verify: (row) => restart.matchesDshIdentity(darwinTarget, row, 'darwin'),
  })
  assert.deepEqual(stopped, [4300, 4242], 'descendants first, root last')
  assert.deepEqual(kills, [[4300, 'SIGTERM'], [4242, 'SIGTERM']])
  console.log('ok: stopTree stops a verified DSH tree leaves-first')
}

// restartCli: a stale hostPid recycled by an unrelated process is left alone,
// and the replacement CLI is still launched.
{
  const logs = []
  const kills = []
  let clock = 0
  const table = new Map([[777, { ppid: 1, args: '/usr/bin/unrelated-daemon' }]])
  const spawned = []
  const fakeChild = {
    pid: 9001,
    once: (event, callback) => {
      if (event === 'spawn') queueMicrotask(callback)
    },
    unref: () => {},
  }
  const rt = {
    platform: 'darwin',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    processTable: async () => table,
    isAlive: (pid) => pid === 777 || pid === 9001,
    kill: (pid, signal) => kills.push([pid, signal]),
    spawn: (command, args) => {
      spawned.push([command, ...args])
      return fakeChild
    },
    confirmMs: 0,
    launchTries: 1,
    launchWaitMs: 0,
  }
  const target = {
    mode: 'cli',
    hostPid: 777,
    appPath: '/usr/local/bin/node',
    args: ['/opt/dsh/node_modules/@deepseek-ai/dsh/lib/cli.js', 'web'],
    execArgv: [],
    cwd: process.cwd(),
  }
  const code = await restart.restartCli(target, (line) => logs.push(line), rt)
  assert.equal(code, 0)
  assert.deepEqual(kills, [], 'the recycled hostPid must not be signalled')
  assert.ok(logs.includes('pid 777 no longer is DSH; skipping'))
  assert.equal(spawned.length, 1, 'the replacement CLI is launched even when the old pid was recycled')
  console.log('ok: restartCli skips a recycled hostPid and still launches the replacement')
}

/* -------------------------------------------------- relaunch working directory */

const cwdDirectory = mkdtempSync(join(tmpdir(), 'dsh-restart-cwd-'))
try {
  assert.equal(restart.resolveWorkingDirectory(cwdDirectory), cwdDirectory, 'a live directory is kept')
  const gone = restart.resolveWorkingDirectory(join(cwdDirectory, 'deleted'))
  assert.equal(gone, process.env.HOME, 'a missing directory falls back to HOME')
  assert.equal(restart.resolveWorkingDirectory(undefined), undefined, 'no recorded cwd stays undefined')
  assert.equal(restart.resolveWorkingDirectory(''), undefined)
  const lines = []
  restart.resolveWorkingDirectory(join(cwdDirectory, 'deleted'), (line) => lines.push(line))
  assert.match(lines.join('\n'), /relaunching from/u, 'the fallback is logged')
  console.log('ok: relaunch cwd falls back to HOME when it disappeared')
} finally {
  rmSync(cwdDirectory, { recursive: true, force: true })
}

// A restart the helper itself initiated must still complete when the process
// table cannot be read: the exit wait falls back to the recorded main pid
// instead of waiting out QUIT_WAIT_MS and "leaving the app alone" — which on
// Windows meant the shell had already been force-killed and never relaunched.
assert.equal(restart.mainExited(0, true), true, 'count 0 is positive proof')
assert.equal(restart.mainExited(1, false), false, 'a live count is never "exited"')
assert.equal(restart.mainExited(null, false), true, 'unreadable table + dead main pid counts as exited')
assert.equal(restart.mainExited(null, true), false, 'unreadable table + live main pid keeps waiting')
assert.equal(restart.mainExited(null, undefined), false, 'unreadable table without a recorded pid keeps waiting')
assert.equal(restart.recordedMainAlive({ mainPid: process.pid }), true, 'a recorded live pid reports alive')
assert.equal(restart.recordedMainAlive({}), undefined, 'no recorded pid reports unknown')
assert.equal(restart.recordedMainAlive({ mainPid: 0 }), undefined)
assert.equal(restart.recordedMainAlive({ mainPid: 'x' }), undefined)
console.log('ok: the exit wait falls back to the recorded main pid when the table is unreadable')

// The CLI relaunch must reproduce the original command line, node flags first.
assert.deepEqual(
  restart.cliSpawnArgs({ execArgv: ['--expose-internals', ''], args: ['/dsh/lib/cli.js', 'web'] }),
  ['--expose-internals', '/dsh/lib/cli.js', 'web'],
  'flags precede positional args and empty strings are dropped',
)
assert.deepEqual(restart.cliSpawnArgs({ args: ['web'] }), ['web'], 'a target without execArgv still relaunches')
assert.deepEqual(restart.cliSpawnArgs({}), [], 'a bare target produces an empty argv')
console.log('ok: cliSpawnArgs reproduces the carrier command line')

// The Windows table cache collapses the 250 ms poll storm into one CIM call
// per TTL window, and `invalidate()` forces the very next read to refresh.
{
  let clock = 0
  let reads = 0
  let last
  const cache = restart.createTableCache(
    async () => {
      reads += 1
      last = `table-${reads}`
      return last
    },
    restart.TABLE_CACHE_MS,
    () => clock,
  )
  assert.equal(await cache(), 'table-1')
  assert.equal(reads, 1)
  clock += 100
  assert.equal(await cache(), 'table-1', 'a fresh snapshot is reused inside the TTL')
  assert.equal(reads, 1)
  clock += restart.TABLE_CACHE_MS
  assert.equal(await cache(), 'table-2', 'an expired snapshot is re-read')
  assert.equal(reads, 2)
  cache.invalidate()
  assert.equal(await cache(), 'table-3', 'invalidate forces the next read to hit the source')
  assert.equal(reads, 3)
}
{
  let reads = 0
  const cache = restart.createTableCache(
    async () => {
      reads += 1
      return null
    },
    restart.TABLE_CACHE_MS,
    () => 0,
  )
  assert.equal(await cache(), null)
  assert.equal(await cache(), null)
  assert.equal(reads, 1, 'an unreadable table keeps its "unknown" verdict for the TTL window')
}
console.log('ok: the Windows table cache serves repeat reads from one snapshot')

// The numeric knobs must honour their environment overrides; checks run in a
// child process because the constants are bound at import time. The module is
// addressed by its file URL and the cwd by a filesystem path, so the probe works
// on Windows as well as on POSIX hosts.
const probeModule = new URL('../restart.mjs', import.meta.url).href
const probe = spawnSync(
  process.execPath,
  [
    '-e',
    `import(${JSON.stringify(probeModule)}).then((m) => console.log(m.QUIT_GRACE_MS + ':' + m.CONFIRM_MS))`,
  ],
  {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, DSH_RESTART_QUIT_GRACE_MS: '1234', DSH_RESTART_CONFIRM_MS: '2500' },
    encoding: 'utf8',
  },
)
assert.equal(probe.status, 0, `probe failed: ${probe.stderr}`)
assert.equal(probe.stdout.trim(), '1234:2500')
console.log('ok: timing knobs honour DSH_RESTART_* overrides')

// DR-2: only plain bundle identifiers may be interpolated into the osascript
// AppleScript source; anything else is skipped before spawning.
for (const good of ['com.deepseek.dsh', 'com.justin.wechatauto', 'a_b-c.1']) {
  assert.equal(restart.isSafeBundleId(good), true, good)
}
for (const bad of ['', 'com.evil" & quit', 'com.x\nto quit', 'com.a;b', 'com.a b', null, undefined, 42]) {
  assert.equal(restart.isSafeBundleId(bad), false, String(bad))
}
console.log('ok: bundle id whitelist rejects anything but plain identifiers')

/* --------------------------------------------------------------- receipts */

{
  const directory = mkdtempSync(join(tmpdir(), 'dsh-restart-receipt-'))
  try {
    const path = join(directory, restart.RECEIPT_FILENAME)
    assert.equal(restart.readReceipt(path), null, 'a missing receipt is simply absent')
    const begun = restart.beginReceipt(path, {
      id: 'r1',
      mode: 'cli',
      hostPid: 111,
      mainPid: null,
      logPath: '/tmp/x.log',
      requestedAtMs: 1_000,
    })
    assert.equal(begun.state, 'requested')
    assert.equal(begun.version, 1)
    assert.equal(begun.requestedAt, '1970-01-01T00:00:01.000Z')
    const running = restart.updateReceipt(path, 'r1', { state: 'running', helperPid: 222, startedAtMs: 1_100 })
    assert.equal(running.state, 'running')
    assert.equal(running.hostPid, 111, 'updates merge into the existing receipt')
    assert.equal(restart.updateReceipt(path, 'other', { state: 'failed' }), null)
    assert.equal(restart.readReceipt(path).state, 'running', 'a stale helper cannot overwrite a newer receipt')
    const done = restart.updateReceipt(path, 'r1', { state: 'succeeded', durationMs: 900, finishedAtMs: 2_000 })
    assert.equal(done.state, 'succeeded')
    assert.equal(done.durationMs, 900)
    assert.equal(done.id, 'r1')
    writeFileSync(path, '{not json')
    assert.equal(restart.readReceipt(path), null, 'a corrupt receipt never breaks the caller')
    assert.equal(restart.updateReceipt(path, 'r1', { state: 'failed' }), null)
    console.log('ok: restart receipt is atomic, id-guarded and tolerant of corrupt files')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

console.log('\nALL RESTART UNIT TESTS PASSED')
