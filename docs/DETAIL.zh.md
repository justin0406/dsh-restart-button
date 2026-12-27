![侧边栏底部「设置」旁的重启按钮，以及点击后弹出的确认框](preview.svg)

# dsh-restart-button

在侧边栏底部「设置」旁加一个 **重启** 按钮。确认后请求当前 DSH 退出，并以干净环境重新拉起
（macOS/Windows 桌面应用，或 `dsh web`）。行为、日志、干跑与环境开关见
[README.zh-CN.md](../README.zh-CN.md)。

## 接口

两个端点都在 `/api/dsh-restart` 下，统一返回 `{ok:true,value}` 或 `{ok:false,error:{code,message}}`。

### `GET|POST /api/dsh-restart/status`

```jsonc
{
  "ok": true,
  "value": {
    "supported": true,          // 本进程能否自行重启
    "mode": "desktop",          // "desktop" | "cli" | null
    "platform": "darwin",       // process.platform
    "reason": null,             // "unsupported-platform" | "not-a-dsh-carrier" | "disabled-by-mode" | "app-bundle-not-found"
    "appPath": "/Applications/DeepSeek Harness.app",
    "appId": "com.deepseek.dsh",// macOS 取自 Info.plist，Windows 为 null
    "mainBinary": "...",        // Electron 主可执行文件
    "mainPid": 4000,            // Electron 主进程，cli 模式为 null
    "hostPid": 4242,            // 本插件所在的进程
    "launchEnvironment": "minimal (LaunchServices, clean env)",
    "inheritedNodeMode": [],    // 本进程里仍存在的 ELECTRON_RUN_AS_NODE 等变量
    "delayMs": 900,             // 助手动作前的延迟（200–10000）
    "dryRun": false,
    "restarting": false,        // 已有助手在跑
    "bootId": "4242-1766892000000", // 宿主身份：pid + 进程启动时间
    "busy": { "available": true, "active": true, "tasks": 1, "jobs": 2 }, // 活跃 Agent / 后台作业
    "installLock": { "locked": false }, // 插件管理器安装锁是否被存活 pid 持有
    "lastRestart": { "id": "…", "state": "succeeded", "durationMs": 9300, "newPid": 5252 }, // 最近回执，可为 null
    "lastRequest": null,        // 上次重启的 {id, at, mode, helperPid, logPath}
    "logDirectory": "/var/folders/.../dsh-restart",
    "token": "…",               // POST /restart 必须回传
    "diagnostics": { "platform": "darwin", "entry": "…", "pid": 4242, "ppid": 4000 }
  }
}
```

`GET` 与 `POST` 行为完全一致，都不会产生副作用。

### `POST /api/dsh-restart/restart`

请求体可选，可覆盖：

```jsonc
{ "token": "…", "dryRun": true, "delayMs": 1500, "force": true }
```

`token` 必填（见下文）。`dryRun` 只对本次调用生效；`delayMs` 会被钳制在 200–10000 ms；`force` 只用于
用户确认忙碌提示后越过 `restart/busy`，不能越过安装锁。

| 状态码 | code | 含义 |
|---|---|---|
| 202 | — | `{accepted:true, mode, helperPid, logPath, restartId}`，重启已交给助手 |
| 202 | — | `{alreadyRequested:true, restarting:true, restartId}`，已有重启在跑，本次没有新动作 |
| 200 | — | 干跑：`{accepted:false, dryRun:true, plan:{…}}`，没有杀进程也没有拉起 |
| 400 | `bridge/invalid-body` | 请求体不是 JSON 对象 |
| 403 | `bridge/forbidden` | 对端、`Host`、`Sec-Fetch-Site` 或 `Origin` 不受信 |
| 403 | `bridge/bad-token` | 缺少或回传了错误的 `token` |
| 405 | `bridge/method-not-allowed` | 重启端点用了 POST 以外的方法 |
| 408 | `bridge/body-timeout` | 请求体未在 10 秒内完整送达 |
| 409 | `restart/unsupported` | 本进程无法自行重启，`diagnostics` 给出原因 |
| 409 | `restart/busy` | 有活跃工作：顶层带 `busy` 与 `forceable:true`，用户确认后带 `force:true` 重试 |
| 409 | `restart/installation-in-progress` | 插件安装/卸载锁仍存活：顶层带 `installLock:{locked:true,pid}`，`force` 无效 |
| 413 | `bridge/body-too-large` | 请求体超过 16 KiB |
| 500 | `restart/spawn-failed` | 助手进程无法启动 |
| 500 | `restart/helper-exited` | 助手在写出第一行日志前就退出了 |
| 500 | `bridge/failed` | 路由处理器抛出异常（含请求流错误），具体原因见插件日志 |

回执状态为 `requested | running | succeeded | failed | cancelled`；失败或取消时带 `reason`（如
`quit-not-confirmed`、`relaunch-failed`、`process-table-unreadable`），成功时带 `durationMs`，CLI 模式另有
新进程 `newPid`。回执按 profile 隔离存放在本机助手临时目录，不含 token、请求头或环境变量。

`busy` 为只读尽力探测：后台作业按每个 live Agent 的 `jobs.list(caller)` 去重计数，Agent 任务读取运行时
`status` / `inbox` 字段（DSH 0.4 公开类型不保证）。服务缺失、异常或安装锁文件损坏一律按无信息放行，
不能因为预检故障锁死按钮；存活安装锁 pid 不能被 `force` 绕过。

### 安全约束

只接受回环地址；`Host` 头必须存在且是回环名（缺失/为空直接拒绝）；拒绝 `sec-fetch-site: cross-site`；
`Origin` 只允许缺省、`dsh-app://app` 或 `webServer.getOrigin()`（不透明的 `Origin: null` 拒绝）；
写操作只接受 POST；请求体上限 16 KiB 且必须在 10 秒内送达。此外 `POST /restart` 必须回传
`GET /status` 下发的 `token`——这补上了最后一种情况：既不发送 `Origin` 也不发送 `Sec-Fetch-Site`
的浏览器（Safari 16.4 之前）里，跨站表单 POST 会被当成同源请求。局域网/手机浏览器访问会被 403 拒绝。

仅在宿主未传已放行 Peer（如 DSH 0.2）时使用的回退信任请求，按 DSH 0.3 的
`ConnectionTrustRequest` 形状构造（`headers`、`method`、`url`、`transport`、`signal`、`socket`）；
针对 DSH 0.4 的契约复核仍待进行。
