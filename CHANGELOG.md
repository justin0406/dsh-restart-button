<h1 align="center">Changelog</h1>

<p align="center"><strong>English</strong> · <a href="./CHANGELOG.zh-CN.md">简体中文</a></p>

All notable changes to [dsh-restart-button](https://github.com/justin0406/dsh-restart-button).

### 2.5.0

- **Know before you restart**: `/status` now reports active agent turns and background jobs
  (`busy`) plus a live plugin-manager install lock (`installLock`). When work is active, `POST /restart`
  answers `409 restart/busy` with the counts; the dialog asks for an explicit second confirmation and
  only that retry sends `force: true`. A live install/removal lock can never be forced and answers
  `409 restart/installation-in-progress`. Probes are optional and fail open, so a missing service or
  unreadable lock file never disables the button.
- **Explain what happened afterwards**: the host writes a per-profile restart receipt before spawning
  the helper; the helper completes it with `succeeded` / `failed` / `cancelled`, duration and (for CLI)
  the replacement pid. `/status` exposes it as `lastRestart`. A failed or cancelled receipt ends the
  waiting state immediately instead of hitting the two-minute timeout, and returning after a
  successful restart shows a dismissible, auto-hiding outcome notice with the duration.
- **Sturdier page handoff**: `bootId` (`pid` + process start time) is compared in addition to
  `hostPid`, so a recycled pid with a different process start still counts as a new host. The final
  navigation uses `location.replace()` with a one-time `dsh-restart-reload` query to bypass an
  Electron-cached old document whose plugin bundle revisions no longer exist on the new host.
- **Receipts are local and scoped**: one receipt file per profile under the helper temp directory,
  written atomically and updated only when its random restart id matches. They contain pids, state,
  duration, reason, and log path — never the CSRF token or environment.
- Inspired by patterns found in other MIT-licensed DSH restart plugins (`dsh-restart-now`,
  `dsh-restart-and-update`, `@moon16u/dsh-restart`, `dsh-restart-worker`); see the README
  acknowledgements. No third-party code was vendored and no new runtime dependency was added.

### 2.4.4

- **Connection trust fallback shape**: align the fallback `ConnectionTrustRequest` fields with the host contract and add contract tests (DR-11).
- **Restart bridge hardening**: improve `readJsonBody` error classification and body timeout, handle request stream errors without misreporting them as bad tokens, serialize concurrent restart requests cleanly, and register routes with explicit `auth: 'required'`.
- **Safer process termination and relaunch**: verify process identity before sending signals so recycled PIDs are never killed, deduplicate launch attempts, and refuse to relaunch when the process table is unreadable.
- **Windows quit performance**: use the recorded PID liveness fast path (`kill 0`) during quit waits instead of repeated full-table PowerShell/CIM queries, and run descendant `taskkill`s concurrently.
- **Guard and helper reliability**: short initial guard tick with capped backoff, fast `alreadyRequested` response when a restart is already underway, `osascript` timeout, and memoized `Info.plist` lookups.

### 2.4.3

- **The webserver's own admission is the gate**: 0.3 authorizes every WebServer route itself (routes
  default to `auth: 'required'`) and hands the admitted Peer to the handler, but the bridge still
  re-ran `ctx.connection.admit()` on a request it rebuilt from the Node `IncomingMessage`, so a
  request the host had already admitted was refused a second time with `bridge/unauthorized` — the
  dialog kept saying "This page is not authorised by DSH". An admitted Peer is now taken as the
  gate; the explicit connection check runs only on hosts that pass no Peer (0.2). The plugin's own
  loopback/Host/Origin fence still applies on top.
- `admit` now also receives an absolute `url` (request target resolved against the `Host` header)
  instead of the bare path.

### 2.4.2

- **DSH 0.3 compatibility**: 0.3 removed `ctx.connection.requestRejection(req)` and replaced it with
  `ctx.connection.admit(request)`, which answers `{ peer }` or `{ rejection: 401 | 403 | 503 }`. The
  gate treated the missing method as a refusal, so on 0.3 every bridge request came back `403`
  `bridge/unauthorized` and the dialog said "This page is not authorised by DSH. Reload the page or
  reopen the app and try again." — a restart was impossible and reloading changed nothing. The gate
  now drives `admit` (and passes the `ConnectionTrustRequest` shape: headers, method, url, socket),
  keeps the 0.2 `requestRejection` path for older hosts, and still fails closed when the service is
  missing, answers something else, or throws.

### 2.4.1

- **Locale subscribe crash**: since 2.4.0 `useSyncExternalStore` received the raw
  `ctx.locale.subscribe` reference, which drops `this` for that class method and throws
  `TypeError: Cannot read properties of undefined (reading 'listeners')` inside the slot host.
  The slot then renders nothing, so the button disappears with no host-side log at all. It now
  receives `subscribe.bind(ctx.locale)`: still one stable reference, no re-subscription churn.
- **Sidebar footer stacking**: the host renders `sidebar.footer.action` in a nowrap flex row and
  the slot wrapper is `display: contents`, so two full-width occupants overlap side by side. The
  plugin now injects a stylesheet that stacks the owning container; it is a no-op outside the DOM,
  so the unit tests stay green.
- **Aligned with the shell's own footer action**: the button matches the host footer action
  geometry (2px side inset, 12px leading padding, 6px icon gap, 12px radius, 14px/22px label)
  instead of bleeding 4px past the sidebar edge.

### 2.4.0

- **Windows path boundary**: `appRootPrefix` now includes the trailing separator, so
  `C:\Apps\DSH-old\unrelated.exe` is no longer matched as a DSH process.
- **Process table null safety**: the "already running" check distinguishes `null` (unreadable)
  from `0` (gone); an unreadable table now fails the restart instead of reporting false success.
- **UTF-8 chunk decoding**: `runCapture` uses `setEncoding('utf8')` so multi-byte characters
  split across chunk boundaries are no longer corrupted to U+FFFD.
- **Tree sweep completeness**: `stopTree` merges first-snapshot survivors into the SIGKILL sweep
  so reparented children are not lost; leftover sweep runs `stopTree` before killing the host.
- **Client race safety**: an operation-generation counter discards stale async responses after
  the dialog is closed; polling and slow-hint timers are saved and cleared on reset/close.
- **Locale subscribe stability**: `useSyncExternalStore` receives the raw `subscribe` function
  instead of an inline arrow, eliminating re-subscription churn.
- **Window restore null guard**: `focusRestoredWindow` skips when the process table is unreadable.
- **Target cleanup on parse failure**: malformed or non-object target files are deleted before
  the helper exits; the direct entry point handles promise rejections.

### 2.3.4

- Both bridge routes now run through `ctx.connection.requestRejection` before anything else, so a
  request is admitted only when DSH's own connection layer vouches for it: the host's Host/Origin
  fence plus the browser credential minted for the window driving this instance. The previous
  loopback check alone let any page in the user's browser reach the routes, since such a page is
  local too. The gate fails closed if the connection service is missing or throws.
- The plugin now declares `connection` as a dependency next to `webServer`.
- A refused request answers `401`/`403` with `bridge/unauthorized`, and the dialog explains it
  instead of falling back to the generic failure text.

### 2.3.3

- CLI (`dsh web`) relaunches now reproduce the carrier's node flags: `execArgv`
  (`--expose-internals`, `--max-old-space-size`, …) is recorded in the task file and prepended to
  the replacement's argv. Previously a relaunch silently dropped those flags.
- Windows: process-table reads during the 250 ms polls are cached for a short TTL, so a full
  quit wait no longer spawns hundreds of PowerShell + CIM round trips. The cache is invalidated
  after every kill and before each "is an instance already up" check, so no decision reads a
  stale snapshot.
- The Host header check no longer accepts `0.0.0.0` (it is "unspecified", not loopback), matching
  the peer-address check that already refused it.
- The settle log now distinguishes "app still has processes" from "process table unreadable",
  instead of claiming live processes when the table simply could not be read.

### 2.3.2

- Fixed a Windows-only failure mode with severe consequences: when the process-table query
  (`Get-CimInstance`) keeps failing, the helper still force-killed the shell after the polite
  close was ignored, but the subsequent "did the main process exit" wait only trusted the
  unreadable table — so it waited out the full 90 s, logged `leaving the app alone`, and never
  relaunched. A restart on a machine with a broken WMI service turned into "quit and never come
  back". The exit wait now falls back to the main pid recorded when the plugin loaded
  (`mainExited`); the "a live instance already exists" check keeps its conservative
  table-only semantics.
- The sidebar button is now locked while a restart is in flight (`disabled` + click guard):
  a second click used to clobber the waiting state and start a second poll loop.
- The helper-start window was raised from 1.2 s to 3 s. On Windows, Electron-as-node cold
  starts plus antivirus scanning could exceed 1.2 s, making every restart fail with a false
  `restart/helper-exited` before the helper had a chance to write its first log line.
- `bridge/bad-token` and `restart/helper-exited` now have dedicated dialog messages instead
  of the generic failure text.

### 2.3.1

- Windows desktop restarts no longer flash the shell's fatal recovery dialog
  ("应用无法启动或已意外停止"). The helper used to take the host down first, but the Electron shell
  supervises that host and turns *any* host exit it did not initiate into its recovery dialog, so the
  dialog appeared for the split second before the shell itself was killed. The shell is now stopped
  before its host, so there is nothing left to report the exit.
- `test/restart.test.mjs` runs on Windows too: the macOS fixtures pin their platform, the probe child is
  spawned through `fileURLToPath`/`import.meta.url` URLs instead of hand-built `file://` paths, and a new
  assertion locks in the shell-before-host teardown order.

### 2.3.0

- An unreadable process table is now treated as **unknown**, not as "the app is gone". Captures that
  overflow 8 MB used to be truncated into unparseable JSON, and a failing `ps`/PowerShell query
  returned an empty table; both made the helper believe the old instance had exited, so it could
  launch a second copy (single-instance lock failure) or leave orphaned children holding the port.
  `processTable()` now returns `null`, and every predicate treats that as "keep waiting".
- Windows window restore no longer spins for 90 s after a successful restart: the loop polls on exit
  code 3 (window not there yet) and gives up on 4 (no `WindowPattern`), which is what the script
  actually produces. Codes 2 and 5 were unreachable.
- `413` responses are delivered again. The body reader destroyed the socket before the handler could
  answer, so an oversized request surfaced as a network error instead of `bridge/body-too-large`.
- `POST /restart` now requires the `token` that `GET /status` hands out (`bridge/bad-token`
  otherwise). Defence in depth for browsers that send neither `Origin` nor `Sec-Fetch-Site`.
- A second click inside the helper-start window no longer starts a second helper: `restarting` is
  claimed before the first `await`.
- CLI mode records the carrier's working directory and falls back to `HOME` if it has disappeared, so
  a restart no longer fails with `ENOENT` after the project directory was deleted.
- Dry run is reported in the dialog instead of waiting two minutes for a host that will never come.
- Carrier detection no longer fires on paths that merely contain `dsh`
  (`/home/x/dsh-notes/main.js`); only `@deepseek-ai/dsh` or a `dsh`-named executable counts.
- Helper logs and orphaned `target-*.json` files older than a week are swept at startup.
- Added CI (macOS + Linux, Node 20/22) and documented every `DSH_RESTART_*` switch.

### 2.2.1

- Windows: `stopTree` no longer uses `taskkill /T /F`. The helper is spawned by the host it is killing,
  so `/T` terminated the helper halfway through the restart. Process trees are now taken from the
  snapshot and killed leaf first, one pid at a time.
- Windows: the desktop quit path falls back to forcing the trees down. A plain `taskkill /PID` only
  posts `WM_CLOSE`, and DSH hides to the tray instead of quitting — the old code waited 90 s and gave
  up ("leaving the app alone"). The polite close is still attempted first; `QUIT_GRACE_MS` (8 s)
  later the app is force-closed.
- Windows: confirmed working on real hardware (2.2.1, 2026-11-05).
- Windows: window restore works again. The pid used to be passed as a trailing `-Command` argument,
  which PowerShell folds into the command text instead of `$args`, so the script searched for process
  0 and exited with code 3. It now travels through `DSH_RESTART_WINDOW_PID`, and a failing `SetFocus`
  is ignored.

### 2.1.0

- Fixed "the dialog stays on *waiting for the new process* forever": the helper's entry-point check
  compared `/var/...` with `/private/var/...` and silently exited. Now `realpathSync` on both sides,
  plus a regression test.
- Host side: if the helper does not write its log within 1.2 s, the bridge returns
  `restart/helper-exited` instead of leaving the UI waiting for two minutes.
- The dialog was rewritten as a self-drawn fixed layer (no `@deepseek-ai/dsh-client-ui-primitives`
  dependency): immutable store snapshots fix "click does nothing" and "dialog opens but cannot be
  closed"; it can be closed with ×, Cancel, backdrop click, or Esc.

### 2.0.0

- Merged two implementations: desktop mode (graceful quit → clean relaunch → liveness confirmation)
  and web mode (process-tree replacement), plus the confirmation dialog and automatic page reload.
