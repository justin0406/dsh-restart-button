<h1 align="center">变更记录</h1>

<p align="center"><a href="./CHANGELOG.md">English</a> · <strong>简体中文</strong></p>

[dsh-restart-button](https://github.com/justin0406/dsh-restart-button) 的全部版本变更。

### 2.5.0

- **重启前先知道会打断什么**：`/status` 新增活跃任务/后台作业统计（`busy`）与插件管理器的实时安装锁
  （`installLock`）。有活跃工作时 `POST /restart` 返回 `409 restart/busy` 并带上数量，弹窗会要求用户
  再明确确认一次，只有这次重试才携带 `force: true`。安装/卸载进行中的锁不可强制绕过，返回
  `409 restart/installation-in-progress`。探测服务缺失或锁文件损坏一律放行（fail-open），不会把按钮锁死。
- **重启后说得清结果**：宿主在派发助手前写下按 profile 隔离的回执，助手完成时补上 `succeeded` /
  `failed` / `cancelled`、耗时以及 CLI 模式的新进程 pid；`/status` 以 `lastRestart` 暴露。失败或取消的
  回执会让等待界面立即报错，不再空等两分钟；成功刷新回来后显示一条可关闭、自动消失的结果通知与耗时。
- **页面接管更稳**：新增 `bootId`（pid + 进程启动时间）与 `hostPid` 一起判定新宿主，避免 pid 复用误判。
  最终跳转改用 `location.replace()` 并附带一次性 `dsh-restart-reload` 查询参数，绕开 Electron 可能缓存的
  旧文档（其插件 bundle 版本戳在新 Host 上已不存在）。
- **回执只在本机、按 profile 隔离**：写入助手临时目录，原子替换、仅在随机重启 id 匹配时更新；内容只有
  pid、状态、耗时、原因与日志路径，不包含 CSRF token 或环境变量。
- 设计借鉴了其它 MIT 许可的 DSH 重启插件（`dsh-restart-now`、`dsh-restart-and-update`、
  `@moon16u/dsh-restart`、`dsh-restart-worker`），见 README 致谢；未拷贝第三方代码，未新增运行时依赖。

### 2.4.4

- **连接信任回退请求形状对齐**：按宿主契约对齐回退路径的 `ConnectionTrustRequest` 字段，并补契约测试（DR-11）。
- **重启桥接加固**：完善 `readJsonBody` 错误分类与读取超时，请求流错误不再误报为 bad-token，并发重启请求只放行一个，路由显式声明 `auth: 'required'`。
- **进程终止与拉起更安全**：发信号前核验进程身份，避免误杀复用的 PID；`attemptLaunch` 去重；进程表不可读时拒绝拉起。
- **Windows 退出性能**：等待退出期间改用已记录 PID 的存活快路径（`kill 0`），不再反复全表 PowerShell+CIM 查询；后代 `taskkill` 并发执行。
- **守卫与助手可靠性**：守卫首轮短 tick + 封顶退避、重启中 `alreadyRequested` 快速返回、`osascript` 超时保护、`Info.plist` 查询记忆化。

### 2.4.3

- **以宿主 WebServer 的放行结果为准**：0.3 会自己鉴权每条 WebServer 路由（路由默认
  `auth: 'required'`）并把已放行的 Peer 传给 handler，而 bridge 仍拿 Node `IncomingMessage`
  重建请求再跑一次 `ctx.connection.admit()`，于是宿主已经放行的请求被第二道门拒掉，弹窗继续提示
  「这个页面没有被 DSH 授权」。现在已放行的 Peer 直接作为准入依据；只有在宿主不传 Peer（0.2）时
  才走显式的连接层校验。插件自身的回环 / Host / Origin 栅栏照旧叠加。
- 传给 `admit` 的 `url` 改为绝对 URL（请求目标按 `Host` 头解析），不再传裸路径。

### 2.4.2

- **DSH 0.3 兼容**：0.3 删掉了 `ctx.connection.requestRejection(req)`，换成
  `ctx.connection.admit(request)`，返回 `{ peer }`（放行）或 `{ rejection: 401 | 403 | 503 }`（拒绝）。
  守卫把「方法不存在」当成拒绝，于是 0.3 上两条 bridge 路由一律返回 `403 bridge/unauthorized`，
  弹窗提示「这个页面没有被 DSH 授权，请刷新页面或重新打开应用后再试。」——重启按钮彻底不可用，
  刷新页面也无济于事。现在守卫走 `admit`（并按 `ConnectionTrustRequest` 传 headers / method /
  url / socket），0.2 的 `requestRejection` 路径保留给旧宿主；服务缺失、返回值不是这两种形状、
  或抛错时仍然 fail closed。

### 2.4.1

- **Locale 订阅崩溃**：2.4.0 起 `useSyncExternalStore` 直接传 `ctx.locale.subscribe` 引用，类方法丢掉
  `this` 后会在 slot 宿主里抛 `TypeError: Cannot read properties of undefined (reading 'listeners')`，
  slot 渲染为空——按钮直接消失，宿主侧也没有任何日志。现在传 `subscribe.bind(ctx.locale)`：仍是
  一次稳定引用，不会重订阅抖动。
- **侧栏底部动作堆叠**：宿主把 `sidebar.footer.action` 渲染在不换行的 flex 行里，而 slot 包装层是
  `display: contents`，两个整宽按钮会并排重叠。插件现在注入一段样式把该容器改成纵向堆叠；
  非 DOM 环境空转，单测不受影响。
- **与宿主自带底部按钮对齐**：按钮几何改为与宿主 footer action 一致（左右各 2px 内缩、12px 左内边距、
  6px 图标间距、12px 圆角、14px/22px 文字），不再向侧栏边缘外溢 4px。

### 2.4.0

- **Windows 路径边界**：`appRootPrefix` 现在包含尾部分隔符，`C:\Apps\DSH-old` 不再被误判为 DSH 进程。
- **进程表 null 安全**：「已有实例」检查区分 `null`（不可读）与 `0`（已退出），不可读时返回失败而非误报成功。
- **UTF-8 chunk 解码**：`runCapture` 用 `setEncoding('utf8')` 修复跨 chunk 多字节字符截断。
- **树清扫完整性**：`stopTree` 合并首次快照存活 PID 到 SIGKILL 清扫；leftover sweep 先 stopTree 再杀 host。
- **客户端竞态安全**：操作代际计数器丢弃弹窗关闭后的迟到响应；轮询和慢提示定时器在 reset/close 时清理。
- **Locale 订阅稳定性**：`useSyncExternalStore` 直接传 `subscribe` 引用，消除重订阅抖动。
- **窗口恢复 null 防护**：进程表不可读时跳过窗口恢复。
- **Target 解析失败清理**：格式错误或非对象 target 文件在退出前删除；直接入口处理 promise rejection。

### 2.3.4

- 两条 bridge 路由现在会先过 `ctx.connection.requestRejection`：只有 DSH 连接层认可的请求才会
  被放行——即主机自身的 Host/Origin 校验，加上宿主为「正在操作这个实例的窗口」签发的浏览器
  凭据。此前只做回环校验，而浏览器里打开的任意网页同样是本机来源，因此都可能调到这两条路由。
  连接服务缺失或抛错时一律拒绝（fail closed）。
- 插件依赖从 `webServer` 扩为 `webServer` + `connection`。
- 被拒绝时返回 `401`/`403` 与 `bridge/unauthorized`，弹窗给出对应说明，不再退化成通用错误。

### 2.3.3

- CLI（`dsh web`）重启现在会还原载体进程的 node 启动旗标：`execArgv`（`--expose-internals`、
  `--max-old-space-size` 等）记录进任务文件并前置到替换进程 argv。此前重开命令会静默丢掉这些旗标。
- Windows：250ms 轮询期间的进程表读取加了短 TTL 缓存，一次完整的退出等待不再起数百个
  PowerShell + CIM 往返。每次击杀后与每次「是否已有活实例」判定前都会失效缓存，
  判定不会读到旧快照。
- Host 头校验不再接受 `0.0.0.0`（它是「未指定地址」，不是回环），与本来就更严格的
  对端地址校验对齐。
- settle 日志把「应用还有进程」与「进程表读不出」区分开，不再在表读不出时谎称还有活进程。

### 2.3.2

- 修复一个仅 Windows、后果严重的失败模式：进程表查询（`Get-CimInstance`）持续失败时，助手
  仍会在礼貌关闭被忽略后强杀外壳，但随后的「主进程退出了吗」等待只信那张读不出的表 ——
  于是等满 90 秒、记下 `leaving the app alone`、永远不重开。WMI 服务损坏的机器上，一次重启
  变成「只退出、不回来」。退出等待现在退回插件加载时记录的主进程 pid（`mainExited`）；
  「已存在实例」检查仍保持只信进程表的保守语义。
- 重启进行中侧边栏按钮锁定（`disabled` + 点击守卫）：此前再点一次会打断等待状态并多起一条
  轮询循环。
- 助手启动观察窗从 1.2 秒放宽到 3 秒。Windows 上 Electron-as-node 冷启动叠加杀软扫描可能
  超过 1.2 秒，慢机器上每次重启都误报 `restart/helper-exited`，而助手其实还没来得及写下第一
  行日志。
- `bridge/bad-token` 与 `restart/helper-exited` 在弹窗里有了专门文案，不再显示通用失败信息。

### 2.3.1

- Windows 桌面版重启不再先闪一下「应用无法启动或已意外停止」的崩溃弹窗。原先助手先拆 host，而
  Electron 主进程（shell）把**任何**非自己发起的 host 退出都当成崩溃上报，于是在 shell 自己被杀前的
  一瞬间弹出了该对话框。现在改为**先杀 shell、再杀 host**，宿主退出时已没有监工。
- `test/restart.test.mjs` 在 Windows 上也能跑了：macOS 夹具显式指定平台，探针子进程改用
  `fileURLToPath`/`import.meta.url` 拼 URL（不再手工拼 `file://`），并新增「shell 先于 host 停止」的断言。

### 2.3.0

- 读不到的进程表现在按**未知**处理，不再当成「App 已经退出」。超过 8 MB 的输出原先会被截尾成无法
  解析的 JSON，`ps`/PowerShell 查询失败也会返回空表——两者都会让助手误判旧实例已退出，从而重复拉起
  （撞单实例锁）或留下占着端口的子进程。`processTable()` 现在返回 `null`，所有谓词把 `null` 当「继续等」。
- Windows 窗口恢复在重启成功后不再空转 90 秒：循环改为在 exit code 3（窗口还没出来）继续轮询、
  exit code 4（拿不到 `WindowPattern`）放弃——这才是脚本真实会返回的码，原来的 2 和 5 不可达。
- `413` 能正常送达了。原先请求体读取器在处理器答复前就销毁了 socket，超限请求表现为网络错误而不是
  `bridge/body-too-large`。
- `POST /restart` 现在要求回传 `GET /status` 下发的 `token`（否则 `bridge/bad-token`），作为既不发送
  `Origin` 也不发送 `Sec-Fetch-Site` 的浏览器场景下的纵深防御。
- 助手启动窗口内再点一次不会起第二个助手：`restarting` 在第一个 `await` 之前就置位。
- CLI 模式记录载体的工作目录，目录消失时回退到 `HOME`，避免项目目录被删后重启以 `ENOENT` 失败。
- 干跑会在弹窗里直接说明，不再干等一个永远不会出现的新 Host 两分钟。
- 载体识别不再被路径里含 `dsh` 的脚本误触发（如 `/home/x/dsh-notes/main.js`），只认 `@deepseek-ai/dsh`
  或名为 `dsh` 的可执行文件。
- 插件启动时清理超过一周的助手日志与残留 `target-*.json`。
- 新增 CI（macOS + Linux，Node 20/22），并把所有 `DSH_RESTART_*` 开关写进文档。

### 2.2.1

- Windows：`stopTree` 不再用 `taskkill /T /F`。助手本身是被它要杀的宿主 spawn 出来的，`/T` 会把
  助手一起杀掉、重启半途中断。现在按快照从叶子往根逐个 pid 杀。
- Windows：desktop 退出路径增加强杀兜底。单独的 `taskkill /PID` 只会发 `WM_CLOSE`，而 DSH 关闭窗口
  是隐藏到托盘、不会退出——旧代码会干等 90 秒后放弃（日志 "leaving the app alone"）。现在先礼貌关闭，
  `QUIT_GRACE_MS`（8 秒）后强制关闭进程树。
- Windows：2.2.1 已在 Windows 实机确认可用（2026-11-05）。
- Windows：窗口恢复恢复可用。pid 之前作为 `-Command` 的尾随参数传入，PowerShell 会把它并入命令文本而
  不是 `$args`，脚本于是去找 pid 0、以退出码 3 结束。现在改用 `DSH_RESTART_WINDOW_PID` 环境变量传递，
  并且 `SetFocus` 失败不再影响结果。

### 2.1.0

- 修复点「重启」后界面永远停在「正在等待新的进程接管…」：助手入口判定在 macOS 上因
  `/var/…` 与 `/private/var/…` 永不相等而静默 `exit 0`。改为两侧 `realpathSync` 比较，并新增回归用例。
- 宿主侧新增保底：助手启动后 1.2 秒内没有写出日志就返回 `restart/helper-exited`，界面立即报错而不是干等两分钟。
- 前端弹窗重写为自绘固定层（不再依赖 `@deepseek-ai/dsh-client-ui-primitives`）：store 用不可变快照，
  修复「点击无反应、弹窗出现即无法关闭」的问题；支持 × / 取消 / 点遮罩 / Esc 四种关闭方式。

### 2.0.0

- 融合两个实现：desktop 模式走「礼貌退出 + 干净环境拉起 + 持续存活确认」，`dsh web` 模式走
  「进程树替换」；新增确认弹窗与 web 端自动重连。
