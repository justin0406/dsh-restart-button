<h1 align="center">dsh-restart-button</h1>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong></p>

<p align="center">
  <a href="https://github.com/justin0406/dsh-restart-button/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/justin0406/dsh-restart-button" /></a>
  <a href="https://github.com/justin0406/dsh-restart-button/actions/workflows/test.yml"><img alt="CI" src="https://github.com/justin0406/dsh-restart-button/actions/workflows/test.yml/badge.svg?branch=main" /></a>
  <a href="https://github.com/justin0406/dsh-restart-button"><img alt="GitHub stars" src="https://img.shields.io/github/stars/justin0406/dsh-restart-button" /></a>
  <a href="https://github.com/justin0406/dsh-restart-button/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
</p>

给 DeepSeek Harness 加一个「重启」按钮：侧边栏底部（设置按钮旁）多出一个小按钮，点一下弹出确认框，
确认后 DSH 走正常退出流程并自动重新启动。

- **桌面应用**（Electron）：整个应用退出后重新打开；
- **`dsh web`**：替换服务端进程树，页面在新 Host 就绪后自动刷新。

macOS 与 Windows 的两种形态都支持。Linux 不做支持（无法实机验证），在 Linux 上按钮会提示
`unsupported-platform`，不会误操作。

需要 **Node.js 20 及以上**（见 `package.json` 的 `engines`）；插件本身没有运行时依赖。

## 支持矩阵

| 运行形态 | macOS | Windows |
|---|---|---|
| 桌面应用（Electron） | ✅ 实机验证（2.1.0，2026-11-04：退出→干净拉起→自动恢复，8.2s） | ✅ 实机验证（2.2.1，2026-11-05；2.3.1 复验：不再闪崩溃弹窗） |
| `dsh web`（CLI 载体） | ✅ 实机验证（2.1.0，2026-11-04：进程树替换 + 页面自动重连） | ✅ 同一实现（进程表用 CIM/PowerShell） |

入口既不是 `dsh-desktop-host` 也不是 `@deepseek-ai/dsh` 时无法重启：bridge 返回
`restart/unsupported` 与诊断信息，弹窗里说明原因，不会误触发任何操作。

## 行为

1. 点侧边栏按钮 → 弹窗询问是否重启，并按当前运行形态说明影响（桌面版会整个退出）。同时只读检查
   活跃任务、后台作业与插件安装锁：有工作时先提示会被打断，第一次确认只发普通请求，Host 返回
   `409 restart/busy` 后弹窗才出现「仍然重启」，第二次确认携带 `force: true` 才真正派发。
   插件安装/卸载锁生效时直接拦截，强制也不能绕过。
2. 确认后 Host 先写一份「已请求」回执，再立刻返回 202（必须先答复，否则进程被杀后前端拿不到响应），
   后台助手接棒。
3. 助手按形态执行：
   - **desktop（macOS）**：用标准 quit AppleEvent 请求应用退出 → 等主进程消失（最多 90 秒；若在退出
     确认框里取消，写 `leaving the app alone` 并放弃）→ 等 App 包内所有进程消失，并等 LaunchServices
     注销该 bundle（`lsappinfo`）→ 静置 3 秒 → 用**干净环境**拉起 → 新主进程持续存活 3 秒才算成功；
     失败按退避重试（`open -a` 4 次，再按 bundle id 兜底 2 次）。
   - **desktop（Windows）**：先向 shell 发礼貌关闭（`taskkill /PID`，不带 `/F`，只发 `WM_CLOSE`）→
     `QUIT_GRACE_MS`（8 秒）后仍在（DSH 关窗只是隐藏到托盘）则强制拆除，**先杀 shell、再杀 host**，
     这样 shell 的监工不会看到一次「无人认领」的 host 退出，也就不会闪崩溃弹窗 → 用干净环境直接拉起
     可执行文件 → 要求新主进程持续存活。
   - **cli**：停掉当前 Host 的进程树 → 等退出 → 用原来的 argv 与工作目录重新 spawn → 确认新进程持续存活。
4. web 模式下前端每 1.2 秒轮询 `/api/dsh-restart/status`：`hostPid` 或 `bootId`（pid + 进程启动时间）
   任一变了就视为新宿主，用带一次性 `dsh-restart-reload` 参数的 `location.replace()` 重载以绕开
   Electron 的旧文档缓存。25 秒后提示可能正停在退出确认框，120 秒仍未回来则提示手动刷新。
5. 助手把回执更新为 `succeeded` / `failed` / `cancelled`，并记录总耗时（CLI 另有新进程 pid）。等待期间
   若同一份回执已失败或取消，弹窗立即显示原因与日志路径，不再空等超时；成功刷新回来后右下角显示
   一条可关闭、会自动消失的重启结果通知。

完整的超时与重试参数见[环境开关](#环境开关)。

## 为什么必须用干净环境拉起

Desktop 的 Host 子进程由 Electron 主进程以 `ELECTRON_RUN_AS_NODE=1` 启动，插件就跑在这个 Host 里。
macOS 的 `open` 会把调用者的环境原样传给新启动的 App —— 于是被拉起的 DSH 以 **Node 模式** 启动，
`app.whenReady()` 里抢不到单实例锁、约 100ms 后 `exit 0`，全程不开窗，日志里只有一条
`electron/shell/common/mac/codesign_util.cc:79] task_name_for_pid: (os/kern) failure (5)`（即 NodeMain 路径）。

`open` 只要 LaunchServices 接受请求就返回 0，所以「发了 open」绝不能当作「重启成功」。本插件因此：

- 拉起时用 `env -i` 只保留 `HOME/USER/LOGNAME/SHELL/TMPDIR/LANG/PATH`（`DSH_RESTART_*` 测试开关透传）；
- Windows 直接 spawn 时也删除 `ELECTRON_RUN_AS_NODE`、`DSH_DESKTOP_NODE_EXECUTABLE`、
  `NODE_OPTIONS`、`NODE_REPL_EXTERNAL_MODULE`；
- 拉起后必须看到新主进程继续存活才写 `relaunched`。

Windows 上是同一个陷阱的另一种形态：直接 spawn 可执行文件会继承助手的环境，而助手本身正是被它要替换的
host 以 `ELECTRON_RUN_AS_NODE=1` 启动的。spawn 前删掉这些变量，新实例才会是「应用」而不是裸 Node 进程。

## 为什么 Windows 要先杀 shell 再杀 host

Electron 主进程（shell）监工 host 子进程，把**任何**非自己发起的 host 退出都当成崩溃，弹出
「应用无法启动或已意外停止」的恢复对话框。所以先杀 host 必然会在 shell 自己被杀前的一瞬间闪出该弹窗。
强制拆除现在改为先杀 shell，等 host 倒下时已经没有监工可以上报。进程表读不到时，用插件加载时记录的
`mainPid` 作为兜底的 shell pid。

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
    "reason": null,             // 不可重启的原因："unsupported-platform" / "not-a-dsh-carrier"
                                // / "disabled-by-mode" / "app-bundle-not-found"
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
    "bootId": "4242-1766892000000", // 本宿主身份：pid + 进程启动时间（防 pid 复用误判）
    "busy": {                   // 活跃工作；available:false 表示服务缺失/探测失败，按放行处理
      "available": true,
      "active": true,
      "tasks": 1,               // 状态为 running 或 inbox 仍有待办的 Agent 数
      "jobs": 2                 // running / stopping 的后台作业数（按 id 去重）
    },
    "installLock": { "locked": false }, // 插件管理器 <profile>/.plugin-manager/run.json 的存活 pid
    "lastRestart": {            // 按 profile 隔离的最近一次回执；没有则为 null
      "id": "…",                // 本轮随机 id
      "state": "succeeded",     // requested | running | succeeded | failed | cancelled
      "mode": "desktop",
      "hostPid": 4242,          // 发起重启的旧宿主
      "mainPid": 4000,
      "logPath": "/var/folders/.../dsh-restart/restart-….log",
      "requestedAt": "2026-12-28T…Z",
      "startedAtMs": 1766892000900,
      "finishedAtMs": 1766892010200,
      "durationMs": 9300,       // 成功/失败/取消时的总耗时
      "newPid": 5252,           // CLI 模式成功时的新宿主 pid
      "reason": "relaunch-failed" // 仅 cancelled/failed，见下
    },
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

`token` 必填（见下文）。`dryRun` 只对本次调用生效；`delayMs` 会被钳制在 200–10000 ms；`force` 仅在
用户确认过忙碌提示后用于越过 `restart/busy`，**不能**越过安装锁。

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
| 409 | `restart/busy` | 有活跃任务或后台作业，顶层带 `busy:{available,active,tasks,jobs}` 与 `forceable:true`；用户确认后带 `force:true` 重试 |
| 409 | `restart/installation-in-progress` | 插件管理器安装/卸载锁的 pid 仍存活，顶层带 `installLock:{locked:true,pid}`；`force` 不可绕过 |
| 413 | `bridge/body-too-large` | 请求体超过 16 KiB |
| 500 | `restart/spawn-failed` | 助手进程无法启动 |
| 500 | `restart/helper-exited` | 助手在写出第一行日志前就退出了 |
| 500 | `bridge/failed` | 路由处理器抛出异常（含请求流错误），具体原因见插件日志 |

`lastRestart.reason` 可能的取值：`quit-not-confirmed`、`relaunch-failed`、`process-table-unreadable`、
`helper-exited`、`spawn-failed`、`helper-error`、`unsupported-platform`。回执只写本机助手临时目录
（文件名按 profile 哈希隔离），内容是 pid、状态、耗时、原因、日志路径与新 pid；**不含 token、请求头
或环境变量**。写回执失败不会影响重启本身。

活跃工作探测是尽力而为的只读检查：后台作业通过 `ctx.get('jobs').list(caller)` 逐个 live Agent 去重
统计；Agent 状态读取运行时的 `status === 'running'` 或 `inbox.nextTurn/nextStep` 待办（DSH 0.4 公开
类型并不保证这些字段存在）。服务缺失、返回形状不符或探测抛错都报 `available:false, active:false`，
按没有信息放行，绝不能因为预检故障把重启按钮永久锁死。安装锁 pid 已死或 `run.json` 损坏同样放行，
插件不会删改管理器自己的文件。

### 安全约束

只接受回环地址；`Host` 头必须存在且是回环名（缺失/为空直接拒绝）；拒绝 `sec-fetch-site: cross-site`；
`Origin` 只允许缺省、`dsh-app://app` 或 `webServer.getOrigin()`（不透明的 `Origin: null` 拒绝）；
写操作只接受 POST；请求体上限 16 KiB 且必须在 10 秒内送达。
此外 `POST /restart` 必须回传 `GET /status` 下发的 `token`——这补上了最后一种情况：既不发送
`Origin` 也不发送 `Sec-Fetch-Site` 的浏览器（Safari 16.4 之前）里，跨站表单 POST 会被当成同源请求。
局域网/手机浏览器访问会被 403 拒绝。

仅在宿主未传已放行 Peer（如 DSH 0.2）时使用的回退信任请求，按 DSH 0.3 的
`ConnectionTrustRequest` 形状构造（`headers`、`method`、`url`、`transport`、`signal`、`socket`）；
针对 DSH 0.4 的契约复核仍待进行。

## 日志

- macOS：`$TMPDIR/dsh-restart/restart-<时间戳>.log`
- Windows：`%TEMP%\dsh-restart\restart-<时间戳>.log`

排错关键字：

| 关键字 | 含义 |
|---|---|
| `helper start` | 助手启动，包含 mode / hostPid / mainPid / app 路径 |
| `asking … to quit` / `close politely` | 已发出退出请求（AppleEvent / 不带 `/F` 的 `taskkill`） |
| `leaving the app alone` | 主进程一直没退出（通常是退出确认框被取消），插件没有动它 |
| `stopping desktop shell process N before its host` | Windows 强制拆除：先杀 shell，避免闪崩溃弹窗 |
| `app torn down` | 整个 App/安装目录的进程都退干净了 |
| `pausing Ns before the first launch` | 拆除与拉起之间的静置期 |
| `launch attempt i/N` | 第 i 次拉起 |
| `bundle-id launch attempt i/2` | macOS 兜底：按 bundle id 拉起 |
| `instance came up and exited again` | 新实例起来又退出（环境或单实例锁问题），会继续重试 |
| `relaunched ... (attempt i)` | 成功，且新主进程已持续存活 |
| `relaunched DSH as pid N` | CLI 模式：替换进程已启动 |
| `restored and focused the window of pid N` | Windows：已把最小化的窗口还原并置前 |
| `working directory ... is gone` | 记录的工作目录已消失，CLI 改从 `HOME` 拉起 |
| `process table unavailable` | `ps`/PowerShell 读不到进程表；助手只停根进程，不假设其余进程已消失 |
| `relaunch FAILED` | 全部尝试失败，需手动打开 |
| `unsupported platform … refusing to restart` | Linux 上助手拒绝执行任何操作 |

插件启动时会清理超过一周的日志与残留 `target-*.json`。

## 干跑

`DSH_RESTART_DRY_RUN=1`（环境变量）或 bundle patch 里 `config: { dryRun: true }`：
`POST /restart` 只返回将要写出的任务文件，不杀进程、不拉起。弹窗会直接说明「没有真的重启」，
不会去等一个永远不会出现的新 Host。

## 环境开关

| 变量 | 默认值 | 作用 |
|---|---|---|
| `DSH_RESTART_MODE` | *（未设置）* | `desktop` / `cli` / `off`。强制指定载体形态，或彻底停用 bridge（`status` 报 `disabled-by-mode`，`restart` 返回 409）。 |
| `DSH_RESTART_DRY_RUN` | *（未设置）* | `1` = 干跑。 |
| `DSH_RESTART_QUIT_WAIT_MS` | 90000 | desktop（macOS）：主进程退出前最多等多久，超时即放弃。 |
| `DSH_RESTART_QUIT_GRACE_MS` | 8000 | desktop（Windows）：礼貌关闭后等多久再强制拆除进程树。 |
| `DSH_RESTART_SETTLE_MS` | 6000 | 主进程退出后，旧应用要多久彻底消失。 |
| `DSH_RESTART_PAUSE_MS` | 3000 | 拆除与首次拉起之间的静置期。 |
| `DSH_RESTART_CONFIRM_MS` | 3000 | 新实例需持续存活多久才算成功。 |
| `DSH_RESTART_LAUNCH_WAIT_MS` | 15000 | 拉起后等新实例出现的最长时间。 |
| `DSH_RESTART_LAUNCH_TRIES` | 4 | 拉起尝试次数（之后 macOS 还有 2 次 bundle id 兜底）。 |
| `DSH_RESTART_PROCESS_WAIT_MS` | 20000 | 进程收到信号后允许多久退出（cli 模式）。 |
| `DSH_RESTART_OPEN_BIN` | `/usr/bin/open` | 覆盖启动器（仅 macOS，测试用）。 |

所有 `DSH_RESTART_*` 变量都会穿过干净环境传给助手，桌面模式下同样生效。取值必须是非负数字，
否则回退到默认值。

注意干净环境只保留 `HOME/USER/LOGNAME/SHELL/TMPDIR/LANG/PATH`，因此被拉起的应用**不会**继承
`http_proxy`、自定义 `NODE_*` 或 shell 注入的变量——这是刻意为之（见下文），但也意味着依赖这些变量的
启动方式必须改由 DSH 自身配置提供。

## 测试

```bash
npm test        # 四套测试，无需安装依赖
```

- `test/restart.test.mjs`：纯函数（macOS/Windows 进程表解析、进程树倒序、环境清洗、App 进程匹配、日志），
  以及「读不到的进程表是未知、不是空」这一契约。
- `test/host.test.mjs`：路由注册、回环/Origin/方法与请求体校验、status token、macOS/Windows 载体识别、
  非支持平台拒绝、任务文件结构，以及活跃任务/安装锁预检、忙碌二次确认与回执写入。
- `test/client.test.mjs`：用迷你 React 渲染真实组件（插槽、弹窗、确认、等待 hostPid 变化后刷新、干跑、
  错误态、i18n），并覆盖 busy 强制确认、失败回执快速报错、bootId 判新、防缓存重载与回来后回执通知。
- `test/helper.test.mjs`：真实运行 `restart.mjs` 替换一个假 CLI 进程树，验证只杀该杀的、拉起后确认存活。
  成功用例同时断言回执补全了 `succeeded`、新 pid 与耗时。

CI 在 macOS 与 Linux、Node 20/22 上跑全部四套（`.github/workflows/test.yml`）。`/var` 与
`/private/var` 的用例仅限 macOS，其他平台跳过。Linux 上助手套件断言的是「拒绝执行」
（`unsupported platform`、不杀任何进程）而非进程替换——助手只在 macOS/Windows 上执行重启。

## 安装

```bash
git clone https://github.com/justin0406/dsh-restart-button.git
npm test
npm pack        # 产出 dsh-restart-button-x.y.z.tgz
```

在 DSH 的插件管理里安装这个 tgz（或本地目录）：

```text
plugin_manager install_bundle  target=/absolute/path/to/dsh-restart-button
plugin_manager remove_bundle   target=dsh-restart-button
```

本地目录安装会以 `link:` 形式进入 profile；首次安装需要重启一次应用才会生效，之后改代码用
`set_plugin enabled=false → true` 即可热加载（HMR 监听会忽略 `node_modules`，所以要靠行级开关触发重新 import）。

## 踩过的坑：/var 与 /private/var

macOS 的 `TMPDIR` 在 `argv` 里是 `/var/folders/...`，而 `import.meta.url` 会解析成
`/private/var/folders/...`。助手脚本若用 `process.argv[1] === fileURLToPath(import.meta.url)`
判断「是否被直接执行」，两者永不相等 → 助手静默退出、什么都不做（表现为点了重启后界面一直等待）。
现在改用 `realpathSync` 比较两侧，并在 `test/helper.test.mjs` 里用一个 `/var` 路径的用例锁住这个行为。

## 变更记录

每个版本见 [CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md)（[English](./CHANGELOG.md)）。

## 已知限制

- **Windows 退出路径**：先尝试 `taskkill /PID` 礼貌关闭（保留 DSH 自己弹确认的可能），但关窗口只会
  隐藏到托盘，因此 `QUIT_GRACE_MS`（8 秒，可用 `DSH_RESTART_QUIT_GRACE_MS` 调整）后助手会强制关闭
  整棵进程树；拉起后要求新主进程持续存活 3 秒才算成功。已在 Windows 实机验证（2.2.1；2.3.1 就
  「先杀 shell 再杀 host」的顺序复验通过）。
- **拉起环境是刻意极简的**：依赖继承来的 `http_proxy`/`NODE_*`/shell 变量的 DSH，重启后会失去这些变量。
  这正是避免下文「Node 模式启动失败」的手段，因此不提供配置项。
- `--port 0` 启动的 `dsh web` 重启后会换端口，前端轮询用的是相对路径，只能提示手动访问新地址；
  默认固定端口时无此问题。
- 桌面版重启必然中断当前会话/turn（进程整体退出）。
- 窗口恢复（最小化 → 正常并置前）只在 Windows 实现。
- 活跃任务计数依赖 DSH 运行时的 Agent 内部字段，字段不存在时只统计后台作业；预检不可用不会阻止重启。

## 致谢

2.5.0 的增量设计来自对 npm 上同类开源插件的源码阅读，所有参考包均为 MIT 许可：

- [`dsh-restart-now`](https://github.com/Mr54233/dsh-restart-now)（1.5.6）：活跃任务 + 安装锁预检、持久化回执与阶段耗时、只读预检接口；
- [`dsh-restart-and-update`](https://github.com/dolacmeo/dsh-restart-and-update)（1.3.0）：重载时附一次性 query 绕开 Electron 文档缓存；
- [`@moon16u/dsh-restart`](https://github.com/moon16u/dsh-pouch)（0.4.6）：pid + 启动时间判定新实例、失败落盘后由新宿主读取；
- [`dsh-restart-worker`](https://github.com/SquirrelJimmy/dsh-restart-worker)（0.6.2）：客户端在重载之间保留状态、错误详情可解释的思路。

本项目只吸收契合「单按钮、macOS/Windows 桌面 + dsh web」定位的小型设计，**没有拷贝第三方代码，也没有
新增运行时依赖**；未引入看门狗、独立恢复控制台、更新中心或自动续聊。

## License

MIT
