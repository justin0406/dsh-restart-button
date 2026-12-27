![The restart button in the sidebar footer beside Settings, and the confirmation dialog it opens](preview.svg)

# dsh-restart-button

Adds a **Restart** button beside Settings in the sidebar footer. Confirming a restart asks the
current DSH process to quit and relaunches it in a clean environment (desktop app on macOS/Windows,
or `dsh web`). Behavior, logs, dry run and environment switches are documented in
[README.md](../README.md).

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
    "reason": null,             // "unsupported-platform" | "not-a-dsh-carrier" | "disabled-by-mode" | "app-bundle-not-found"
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
    "lastRequest": null,        // {at, mode, helperPid, logPath} of the last restart
    "logDirectory": "/var/folders/.../dsh-restart",
    "token": "…",               // required by POST /restart
    "diagnostics": { "platform": "darwin", "entry": "…", "pid": 4242, "ppid": 4000 }
  }
}
```

`GET` and `POST` behave identically and neither mutates anything.

### `POST /api/dsh-restart/restart`

The body is optional and may override two things:

```jsonc
{ "token": "…", "dryRun": true, "delayMs": 1500 }
```

`token` is mandatory (see below). `dryRun` forces a dry run for this call only; `delayMs` is clamped
to 200–10000 ms.

| Status | Code | Meaning |
|---|---|---|
| 202 | — | `{accepted:true, mode, helperPid, logPath}` — the helper owns the restart now |
| 202 | — | `{alreadyRequested:true}` — a restart is already in flight; nothing new started |
| 200 | — | dry run: `{accepted:false, dryRun:true, plan:{…}}`; nothing was killed or launched |
| 400 | `bridge/invalid-body` | body is not a JSON object |
| 403 | `bridge/forbidden` | peer, `Host`, `Sec-Fetch-Site` or `Origin` is not trusted |
| 403 | `bridge/bad-token` | the `token` from `GET /status` is missing or wrong |
| 405 | `bridge/method-not-allowed` | the restart endpoint was called with something other than POST |
| 408 | `bridge/body-timeout` | request body was not fully received within 10 s |
| 409 | `restart/unsupported` | this process cannot restart itself; `diagnostics` says why |
| 413 | `bridge/body-too-large` | body exceeded 16 KiB |
| 500 | `restart/spawn-failed` | the helper process could not be spawned |
| 500 | `restart/helper-exited` | the helper died before writing its first log line |
| 500 | `bridge/failed` | the route handler threw (including request stream errors); the reason is in the plugin log |

### Security

Loopback peers only; the `Host` header must be present and a loopback name (missing or empty is
rejected); `sec-fetch-site: cross-site` is rejected; `Origin` must be absent, `dsh-app://app`, or
`webServer.getOrigin()` (an opaque `Origin: null` is rejected); mutating calls must be POST; bodies
are capped at 16 KiB and must arrive within 10 s. On top of that, `POST /restart` must echo the
`token` that `GET /status` just handed out — that closes the remaining hole for browsers that send
neither `Origin` nor `Sec-Fetch-Site` (Safari before 16.4), where a cross-site form post would
otherwise look like a same-origin request. Requests from the LAN or a phone browser get 403.

The fallback trust request (used only when a host passes no admitted peer, e.g. DSH 0.2) mirrors the
DSH 0.3 `ConnectionTrustRequest` shape (`headers`, `method`, `url`, `transport`, `signal`, `socket`);
re-checking that contract against DSH 0.4 is still pending.
