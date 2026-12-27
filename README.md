<h1 align="center">dsh-restart-button</h1>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

<p align="center">
  <a href="https://github.com/justin0406/dsh-restart-button/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/justin0406/dsh-restart-button" /></a>
  <a href="https://github.com/justin0406/dsh-restart-button/actions/workflows/test.yml"><img alt="CI" src="https://github.com/justin0406/dsh-restart-button/actions/workflows/test.yml/badge.svg?branch=main" /></a>
  <a href="https://github.com/justin0406/dsh-restart-button"><img alt="GitHub stars" src="https://img.shields.io/github/stars/justin0406/dsh-restart-button" /></a>
  <a href="https://github.com/justin0406/dsh-restart-button/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
</p>

A one-click restart button for [DeepSeek Harness](https://github.com/deepseek-ai). It adds a small
button next to **Settings** at the bottom of the sidebar; clicking it opens a confirmation dialog and
then restarts DSH properly:

- **desktop app** (Electron): the app quits through its normal quit flow and is relaunched;
- **`dsh web`**: the server process tree is replaced and the page reloads once the new host answers.

Both shapes are supported on **macOS** and **Windows**. Linux is not supported (it could not be
verified on real hardware); on Linux the button reports `unsupported-platform` and never misbehaves.

Requires **Node.js 20 or newer** (`engines` in `package.json`); the plugin itself has no runtime
dependencies.

## Support matrix

| Shape | macOS | Windows |
|---|---|---|
| Desktop app (Electron) | ✅ verified on hardware (2.1.0, 2026-11-04: quit → clean relaunch → recovery, 8.2s) | ✅ verified on hardware (2.2.1, 2026-11-05; re-verified in 2.3.1: no recovery dialog flashes) |
| `dsh web` (CLI carrier) | ✅ verified on hardware (2.1.0, 2026-11-04: process-tree replacement + automatic page reload) | ✅ same implementation (process table via CIM/PowerShell) |

Where the plugin cannot restart DSH (the entry point is neither `dsh-desktop-host` nor
`@deepseek-ai/dsh`), the bridge answers `restart/unsupported` with diagnostics, the dialog explains
why, and nothing is killed.

## Behavior

1. Click the sidebar button → a dialog asks for confirmation and explains the impact for the current
   shape (the desktop app quits completely). It also reads active agent turns, background jobs and
   the plugin-manager install lock. With active work the first confirmation sends a normal request;
   the host answers `409 restart/busy`, the dialog offers **Restart anyway**, and only that second
   confirmation carries `force: true`. A live install/removal lock is a hard stop and cannot be forced.
2. On confirmation the host first writes a `requested` receipt, then answers `202` immediately — it
   has to, because the process is about to die and the page needs the response — and a detached
   helper takes over.
3. The helper branches by shape:
   - **desktop (macOS)**: ask the app to quit through the standard quit AppleEvent → wait for the main
     process to disappear (up to 90 s; if the quit confirmation was cancelled it logs
     `leaving the app alone` and gives up) → wait for every process under the app bundle to disappear
     and for LaunchServices to drop the registration (`lsappinfo`) → pause 3 s → launch with a
     **clean environment** → the new main process has to stay alive for 3 s to count as success;
     failures are retried with backoff (`open -a` 4 times, then the bundle id twice).
   - **desktop (Windows)**: post a polite close to the shell (`taskkill /PID`, no `/F`), which only
     sends `WM_CLOSE` → if the app is still there after `QUIT_GRACE_MS` (8 s) — DSH hides to the tray
     instead of quitting — force the **shell down first, then its host**, so the shell's supervisor
     never sees an unattended host exit and no recovery dialog flashes → launch the executable
     directly with a clean environment → require the new main process to stay alive.
   - **cli**: stop the current host's process tree → wait for exit → spawn again with the original
     argv and working directory → confirm the replacement stays alive.
4. In web mode the page polls `/api/dsh-restart/status` every 1.2 s. A changed `hostPid` **or**
   `bootId` (pid plus process start time) counts as a new host, and the page navigates with
   `location.replace()` carrying a one-time `dsh-restart-reload` query so an Electron-cached old
   document cannot survive. After 25 s it hints that the app may be showing a quit confirmation; after
   120 s it asks for a manual refresh.
5. The helper finishes the receipt with `succeeded`, `failed` or `cancelled`, total duration and (in
   CLI mode) the replacement pid. If the matched receipt turns failed or cancelled while the old host
   is still answering, the dialog reports the reason and log path immediately instead of waiting out
   the timeout. After a successful reload a dismissible, auto-hiding bottom-right notice shows the
   outcome and duration.

The full timing table is under [Environment switches](#environment-switches).

## Why the relaunch needs a clean environment

The desktop Host child is spawned by the Electron main process with `ELECTRON_RUN_AS_NODE=1`, and the
plugin runs inside that Host. On macOS `open` passes the caller's environment to the app it launches
— so the new DSH instance starts in **Node mode**, fails to take the single-instance lock in
`app.whenReady()`, and exits 0 about 100 ms later without ever opening a window. The only log line is
`electron/shell/common/mac/codesign_util.cc:79] task_name_for_pid: (os/kern) failure (5)` (the
`NodeMain()` path).

`open` returns 0 as soon as LaunchServices accepts the request, so "I called open" must never be
treated as "the restart worked". Therefore the plugin:

- launches with `env -i` keeping only `HOME/USER/LOGNAME/SHELL/TMPDIR/LANG/PATH` (plus `DSH_RESTART_*`
  test switches);
- when spawning directly on Windows, deletes `ELECTRON_RUN_AS_NODE`, `DSH_DESKTOP_NODE_EXECUTABLE`,
  `NODE_OPTIONS` and `NODE_REPL_EXTERNAL_MODULE`;
- only writes `relaunched` once the new main process has stayed alive.

On Windows the same trap exists in a different form: spawning the executable inherits the helper's
environment, and the helper itself was started with `ELECTRON_RUN_AS_NODE=1` by the host it is
replacing. Stripping those variables before the spawn is what keeps the new instance an app rather
than a bare Node process.

## Why the shell is stopped before its host (Windows)

The Electron shell supervises its host child and turns *any* host exit it did not initiate into its
fatal recovery dialog ("应用无法启动或已意外停止"). Killing the host first therefore flashed that
dialog for the split second before the shell itself was killed. The forced teardown now stops the
shell first, so by the time the host goes down there is no supervisor left to report it. When the
process table cannot be read, the `mainPid` recorded at plugin load is used as the fallback shell pid.

## API

Both endpoints live under `/api/dsh-restart` and answer `{ok:true,value}` or
`{ok:false,error:{code,message}}`.

### `GET|POST /api/dsh-restart/status`

```jsonc
{
  "ok": true,
  "value": {
    "supported": true,          // false when this process cannot restart itself
    "mode": "desktop",          // "desktop" | "cli" | null
    "platform": "darwin",       // process.platform
    "reason": null,             // why it is unsupported: "unsupported-platform",
                                // "not-a-dsh-carrier", "disabled-by-mode", "app-bundle-not-found"
    "appPath": "/Applications/DeepSeek Harness.app",
    "appId": "com.deepseek.dsh",// from Info.plist on macOS, null on Windows
    "mainBinary": "...",        // Electron main executable
    "mainPid": 4000,            // Electron main process, null in cli mode
    "hostPid": 4242,            // the process this plugin runs in
    "launchEnvironment": "minimal (LaunchServices, clean env)",
    "inheritedNodeMode": [],    // ELECTRON_RUN_AS_NODE & friends still set here
    "delayMs": 900,             // delay before the helper acts (200–10000)
    "dryRun": false,
    "restarting": false,        // a helper is already running
    "bootId": "4242-1766892000000", // this host's identity: pid + process start time
    "busy": {                   // active work; available:false means unavailable/failed and is treated as clear
      "available": true,
      "active": true,
      "tasks": 1,               // agents with status running or pending inbox work
      "jobs": 2                 // running / stopping background jobs, deduplicated by id
    },
    "installLock": { "locked": false }, // live pid from <profile>/.plugin-manager/run.json
    "lastRestart": {            // per-profile latest receipt, or null
      "id": "…",                // random id for this restart round
      "state": "succeeded",     // requested | running | succeeded | failed | cancelled
      "mode": "desktop",
      "hostPid": 4242,          // the old host that requested the restart
      "mainPid": 4000,
      "logPath": "/var/folders/.../dsh-restart/restart-….log",
      "requestedAt": "2026-12-28T…Z",
      "startedAtMs": 1766892000900,
      "finishedAtMs": 1766892010200,
      "durationMs": 9300,       // total time on terminal states
      "newPid": 5252,           // replacement pid for successful CLI restarts
      "reason": "relaunch-failed" // cancelled/failed only; see below
    },
    "lastRequest": null,        // {id, at, mode, helperPid, logPath} of the last request
    "logDirectory": "/var/folders/.../dsh-restart",
    "token": "…",               // required by POST /restart
    "diagnostics": { "platform": "darwin", "entry": "…", "pid": 4242, "ppid": 4000 }
  }
}
```

`GET` and `POST` behave identically and neither mutates anything.

### `POST /api/dsh-restart/restart`

The body is optional and may override:

```jsonc
{ "token": "…", "dryRun": true, "delayMs": 1500, "force": true }
```

`token` is mandatory (see below). `dryRun` forces a dry run for this call only; `delayMs` is clamped
to 200–10000 ms; `force` is only for acknowledging the busy prompt and bypassing `restart/busy` — it
**never** bypasses the install lock.

| Status | Code | Meaning |
|---|---|---|
| 202 | — | `{accepted:true, mode, helperPid, logPath, restartId}` — the helper owns the restart now |
| 202 | — | `{alreadyRequested:true, restarting:true, restartId}` — a restart is already in flight; nothing new started |
| 200 | — | dry run: `{accepted:false, dryRun:true, plan:{…}}`; nothing was killed or launched |
| 400 | `bridge/invalid-body` | body is not a JSON object |
| 403 | `bridge/forbidden` | peer, `Host`, `Sec-Fetch-Site` or `Origin` is not trusted |
| 403 | `bridge/bad-token` | the `token` from `GET /status` is missing or wrong |
| 405 | `bridge/method-not-allowed` | the restart endpoint was called with something other than POST |
| 408 | `bridge/body-timeout` | request body was not fully received within 10 s |
| 409 | `restart/unsupported` | this process cannot restart itself; `diagnostics` says why |
| 409 | `restart/busy` | active tasks/jobs; top-level `busy:{available,active,tasks,jobs}` and `forceable:true`; retry with `force:true` after the user confirms |
| 409 | `restart/installation-in-progress` | the plugin-manager install/removal lock pid is alive; top-level `installLock:{locked:true,pid}`; `force` does not bypass it |
| 413 | `bridge/body-too-large` | body exceeded 16 KiB |
| 500 | `restart/spawn-failed` | the helper process could not be spawned |
| 500 | `restart/helper-exited` | the helper died before writing its first log line |
| 500 | `bridge/failed` | the route handler threw (including request stream errors); the reason is in the plugin log |

Possible `lastRestart.reason` values: `quit-not-confirmed`, `relaunch-failed`,
`process-table-unreadable`, `helper-exited`, `spawn-failed`, `helper-error`, `unsupported-platform`.
Receipts live in the local helper temp directory (file name namespaced by a hash of the profile) and
contain pids, state, duration, reason, log path and the replacement pid — **never the token, request
headers or environment**. A receipt write that fails never affects the restart itself.

Active-work probing is best-effort and read-only: background jobs are counted with
`ctx.get('jobs').list(caller)` for each live agent and deduplicated by id; agent activity reads
runtime `status === 'running'` or pending `inbox.nextTurn/nextStep` entries (these fields are not
guaranteed by the public DSH 0.4 type). Missing services, unexpected shapes or a throwing probe return
`available:false, active:false` and are treated as clear — a broken preflight must never disable the
button. A dead install-lock pid or a corrupt `run.json` is also treated as clear, and the plugin never
deletes or modifies the manager's own files.

### Security

Loopback peers only; the `Host` header must be present and a loopback name (missing or empty is
rejected); `sec-fetch-site: cross-site` is rejected; `Origin` must be absent, `dsh-app://app`, or
`webServer.getOrigin()` (an opaque `Origin: null` is rejected); mutating calls must be POST; bodies
are capped at 16 KiB and must arrive within 10 s. On top of that, `POST /restart` must echo the `token` that
`GET /status` just handed out — that closes the remaining hole for browsers that send neither
`Origin` nor `Sec-Fetch-Site` (Safari before 16.4), where a cross-site form post would otherwise look
like a same-origin request. Requests from the LAN or a phone browser get 403.

The fallback trust request (used only when a host passes no admitted peer, e.g. DSH 0.2) mirrors the
DSH 0.3 `ConnectionTrustRequest` shape (`headers`, `method`, `url`, `transport`, `signal`, `socket`);
re-checking that contract against DSH 0.4 is still pending.

## Logs

- macOS: `$TMPDIR/dsh-restart/restart-<timestamp>.log`
- Windows: `%TEMP%\dsh-restart\restart-<timestamp>.log`

| Keyword | Meaning |
|---|---|
| `helper start` | helper started; includes mode / hostPid / mainPid / app path |
| `asking … to quit` / `close politely` | the quit request was sent (AppleEvent / `taskkill` without `/F`) |
| `leaving the app alone` | the main process never exited (usually the quit confirmation was cancelled); nothing was done |
| `stopping desktop shell process N before its host` | Windows: forced teardown, shell first so no recovery dialog flashes |
| `app torn down` | every process of the app/install directory is gone |
| `pausing Ns before the first launch` | the quiet period between teardown and relaunch |
| `launch attempt i/N` | launch attempt i |
| `bundle-id launch attempt i/2` | macOS fallback launch through the bundle identifier |
| `instance came up and exited again` | the new instance started and died again (environment or single-instance lock); retrying |
| `relaunched ... (attempt i)` | success, and the new main process is stable |
| `relaunched DSH as pid N` | CLI mode: the replacement process started |
| `restored and focused the window of pid N` | Windows: the minimised window was brought back |
| `working directory ... is gone` | the recorded cwd disappeared; the CLI was relaunched from `HOME` |
| `process table unavailable` | `ps`/PowerShell could not be read; the helper stopped the root without its descendants instead of assuming everything was already gone |
| `relaunch FAILED` | every attempt failed; open the app manually |
| `unsupported platform … refusing to restart` | the helper refuses to touch anything on Linux |

Logs and orphaned `target-*.json` files older than a week are swept when the plugin starts.

## Dry run

Set `DSH_RESTART_DRY_RUN=1`, or `config: { dryRun: true }` in the bundle patch: `POST /restart` only
returns the target file it would write and neither kills nor launches anything. The dialog reports
that nothing was restarted instead of waiting for a new host.

## Environment switches

| Variable | Default | Effect |
|---|---|---|
| `DSH_RESTART_MODE` | *(unset)* | `desktop`, `cli`, or `off`. Forces the carrier shape, or disables the bridge entirely (`status` reports `disabled-by-mode`, `restart` answers 409). |
| `DSH_RESTART_DRY_RUN` | *(unset)* | `1` = dry run (see above). |
| `DSH_RESTART_QUIT_WAIT_MS` | 90000 | desktop (macOS): how long the main process may take to exit before the helper gives up. |
| `DSH_RESTART_QUIT_GRACE_MS` | 8000 | desktop (Windows): how long the polite close gets before the tree is forced down. |
| `DSH_RESTART_SETTLE_MS` | 6000 | how long the old app has to disappear completely once its main process exited. |
| `DSH_RESTART_PAUSE_MS` | 3000 | quiet period between teardown and the first launch. |
| `DSH_RESTART_CONFIRM_MS` | 3000 | a relaunched instance must stay alive this long to count as success. |
| `DSH_RESTART_LAUNCH_WAIT_MS` | 15000 | how long to wait for a launched instance to appear at all. |
| `DSH_RESTART_LAUNCH_TRIES` | 4 | launch attempts before the macOS bundle-id fallback (2 more). |
| `DSH_RESTART_PROCESS_WAIT_MS` | 20000 | how long a process may take to exit after being signalled (cli mode). |
| `DSH_RESTART_OPEN_BIN` | `/usr/bin/open` | overrides the launcher (macOS only; used by tests). |

All `DSH_RESTART_*` variables are passed through the clean LaunchServices environment, so they reach
the helper even in desktop mode. Values must be non-negative numbers; anything else falls back to the
default.

Note that the clean environment keeps only `HOME/USER/LOGNAME/SHELL/TMPDIR/LANG/PATH`, so the
relaunched app does **not** inherit `http_proxy`, custom `NODE_*` settings or shell-injected
variables — that is deliberate (see below), but it means a launch that depends on them must get them
from DSH's own configuration instead.

## Tests

```bash
npm test        # no dependencies required
```

Four suites:

- `test/restart.test.mjs` — pure functions (macOS/Windows process-table parsing, descendant order,
  environment cleaning, app-process matching, logging) plus the "an unreadable process table is
  unknown, never empty" contract.
- `test/host.test.mjs` — route registration, loopback/Origin/method/body validation, the status token,
  macOS/Windows carrier detection, unsupported platforms, target-file shape, active-work/install-lock
  preflight, the busy second confirmation and receipt creation.
- `test/client.test.mjs` — mounts the real components with a tiny React (slots, dialog, confirm,
  reload after the host pid changes, dry run, error states, i18n), plus busy force confirmation, fast
  failure from a receipt, bootId detection, cache-busted reload and the post-reload notice.
- `test/helper.test.mjs` — actually runs `restart.mjs` against a fake CLI process tree and checks that
  it kills only what it should and confirms the replacement. The success case also asserts the receipt
  reaches `succeeded` with the replacement pid and duration.

CI runs all four on macOS and Linux with Node 20 and 22 (`.github/workflows/test.yml`). The
`/var` vs `/private/var` case is macOS-only and skips elsewhere. On Linux the helper suite asserts
the refusal (`unsupported platform`, nothing killed) instead of the replacement, because the helper
only restarts on macOS/Windows.

## Install

From a checkout:

```bash
git clone https://github.com/justin0406/dsh-restart-button.git
npm test
npm pack        # produces dsh-restart-button-x.y.z.tgz
```

Then, in DSH, install the tarball (or the directory) through the plugin manager:

```text
plugin_manager install_bundle  target=/absolute/path/to/dsh-restart-button
plugin_manager remove_bundle   target=dsh-restart-button
```

Installing from a local directory adds a `link:` dependency to the profile; the first install requires
one app restart to take effect. After that, code changes can be hot-loaded with
`set_plugin enabled=false → true` (the HMR watcher ignores `node_modules`, so the row-level toggle is
what triggers a re-import).

## Pitfalls hit while building this

**`/var` vs `/private/var`.** macOS reports `TMPDIR` as `/var/folders/...` in `argv`, while
`import.meta.url` resolves to `/private/var/folders/...`. A helper that decides "am I the entry point?"
with `process.argv[1] === fileURLToPath(import.meta.url)` is therefore never the entry point: it exits
silently and does nothing, which looks like "the button waits forever". The helper now compares
`realpathSync` on both sides, and `test/helper.test.mjs` locks this in with a `/var`-path case.

## Changelog

Every release is listed in [CHANGELOG.md](./CHANGELOG.md) ([简体中文](./CHANGELOG.zh-CN.md)).

## Known limitations

- **Windows quit path**: quitting keeps a polite `taskkill /PID` first (so DSH could still show its
  own confirmation), but because closing the window only hides DSH to the tray, the helper forces the
  process trees down after `QUIT_GRACE_MS` (8 s, `DSH_RESTART_QUIT_GRACE_MS`). The relaunch requires
  the new main process to stay alive for 3 s. Verified on Windows hardware (2.2.1, and re-verified in
  2.3.1 for the shell-before-host order).
- **The relaunch environment is deliberately minimal**, so a DSH that depends on inherited
  `http_proxy`/`NODE_*`/shell variables will come back without them. This is what prevents the
  Node-mode relaunch failure described below; it is not configurable on purpose.
- A `dsh web` started with `--port 0` comes back on a different port; the page polls relative paths,
  so it can only ask you to open the new address. Fixed ports are fine.
- Restarting the desktop app necessarily interrupts the current turn/session.
- Window restore (minimised → normal and focused) is implemented for Windows only.
- Active task counts rely on DSH runtime agent internals; when those fields are absent only background
  jobs are counted. An unavailable preflight never blocks a restart.

## Acknowledgements

The 2.5.0 additions were informed by reading other open-source DSH restart plugins on npm. Every
reference package is MIT licensed:

- [`dsh-restart-now`](https://github.com/Mr54233/dsh-restart-now) (1.5.6): active-task + install-lock
  preflight, persistent receipts with timings, read-only preflight;
- [`dsh-restart-and-update`](https://github.com/dolacmeo/dsh-restart-and-update) (1.3.0): one-time
  query on reload to bypass Electron's cached document;
- [`@moon16u/dsh-restart`](https://github.com/moon16u/dsh-pouch) (0.4.6): pid + start time to identify
  a new instance, failure persisted for the next host;
- [`dsh-restart-worker`](https://github.com/SquirrelJimmy/dsh-restart-worker) (0.6.2): carrying client
  state across reloads and surfacing actionable errors.

Only small ideas fitting the single-button macOS/Windows desktop + `dsh web` scope were absorbed.
**No third-party code was copied and no runtime dependency was added.** Watchdogs, a separate recovery
console, an update centre and automatic chat continuation were deliberately left out.

## License

MIT
