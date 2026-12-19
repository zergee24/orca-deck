# ORCA DECK

[v0.4 自托管 Relay](#v04-远程-relay-副屏自托管指南)为 Mac 副屏提供端到端加密远程通道，默认关闭。

> 面向 macOS 的 **Orca** 多智能体副屏中控台（`v0.3.0`），支持 **ADB 平板副屏模式** 与 **本机浏览器模式** 双形态运行。  
> **100% 本地运行 · 零云端上传 · 零硬编码密钥 · OLED 全黑低功耗设计**

ORCA DECK 通过本机 Orca CLI、只读 SQLite、本地纯文件信号引擎、增量日志遥测与原生事件驱动上下文感知，将 Mac 上的多智能体工作态实时投影到桌面 Android 横屏平板或本机独立浏览器窗口，提供 `BOT | 事项 | 态势` 同级三主舞台、工作事项两级看板、北京时间工作简报、乐观锁待拍板答复、右侧栏活体第二大脑（Context Lens）、液态极光算力遥测、静默卡顿哨兵、实时工具微动作、模型额度监控与自动化任务倒计时，并支持一键唤屏切回 Mac 对应上下文。

---

## 两种运行模式

| 模式 | 适用场景 | 监听地址与依赖 | 推荐打开方式 |
| --- | --- | --- | --- |
| **`adb`（默认）** | Android 横屏平板副屏（USB 直连或无线局域网） | 局域网 HTTPS `:3721`（自签证书）+ 本机 USB HTTP `127.0.0.1:3722` + `adb-keepalive` 自动保活 | `npm run manage -- pair` 生成配对码在平板打开 |
| **`browser`** | 直接在当前 Mac 浏览器 / 外接显示器 / 独立无地址栏 App 窗口打开 | **纯本机回环** `127.0.0.1:3722`（默认），**免证书、免局域网监听、零 ADB 依赖** | `npm run open` 一键免密直开（自动消费一次性短时令牌） |

模式优先级：`CLI 参数 (--mode)` > `环境变量 (ORCA_DECK_MODE)` > `配置文件 (~/.config/orca-deck/config.json)` > `默认 (adb)`。

---

## 核心特性（v0.4.0）

- **`BOT | 事项 | 态势` 同级三主舞台与 Deck Signals 通用信号引擎（V0.3）**：
  - 左侧主舞台等宽切换 **Bot 会话 / 工作事项 / 态势总览** 三视图；`态势` 视图纯本地监听 `~/.config/orca-deck/signals/*.json` 与预期清单 `signals.expected.json`，支持时钟主动超期降级、工作日放宽与 `POST /api/open-link` 安全唤起，坚持「太平静默、有事亮灯、防假绿」。
- **右侧栏活体第二大脑 Context Lens（V0.3）**：
  - 原生 Swift 事件驱动助手按需感知白名单工作窗口（Google Chrome / Orca Chrome / 飞书独立文档），经本机零 Token 脱敏引擎关联当前事项、会话、态势与知识图谱，并通过 P1–P4 优先级仲裁、3s 进入防抖、20s 最短驻留与 10s 离场宽限杜绝闪烁，原始标题与 URL 永不离开本机服务端内存。

- **ADB / 本机浏览器双模式自由切换**：
  - 安装与配置阶段（`bash scripts/install-launchd.sh` 或 `npm run setup`）可选 `adb`（平板副屏）或 `browser`（纯本机浏览器），也可通过 `npm run manage -- mode [adb|browser]` 随时查看与切换；
  - `browser` 模式仅监听本机回环地址，零证书、零 ADB 依赖，配合 `npm run open` 通过本机私钥管理套接字签发 60 秒一次性令牌一键免密直开独立 App 窗口。
- **液态极光算力能量核（`tok/s`）与今日里程表**：
  - 零外部依赖、零网络请求的本地只读增量尾部采样器（`server/telemetry.ts`），按 `inode + size + byteOffset` 增量读取近 24 小时活跃的系统/Orca 托管 Codex 日志（兼容 `token_usage_record` 与旧式 `event_msg/token_count`）、Antigravity（Orca 托管与独立 `~/.gemini/antigravity/`）`transcript.jsonl` 以及 Claude Code（`~/.claude/projects/` / `CLAUDE_CONFIG_DIR/projects`）JSONL 日志；
  - 顶栏呼吸位采用纯 GPU `transform/opacity` 驱动的双层反向极光 + 等离子能量球（按吞吐率分 4 档热力光谱：`cool` / `steady` / `warm` / `hot`）；如 macOS 开启了「减弱动态效果」（`prefers-reduced-motion`），默认尊重系统设置保持静止，同时右栏遥测与值守视图提供一键独立动效开关，可随时在尊重系统设置与强制开启动效间切换；
  - 点击展开右侧 **「LIVE · 算力遥测」** 面板，查看 Codex / AGY / Claude 三通道实时速率、今日输出/输入/缓存命中率里程表及近 15 分钟吞吐柱图。
- **Bot 会话灯墙与侧边栏同步**：
  - 只读读取 Orca `profile-state.db`，与 Mac 端 Orca 侧边栏 Bot 排序实时保持一致；
  - 区分 **待拍板 / 运行中 / 故障 / 等待外部 / 有更新 / 空闲** 6 档状态色与差异化微动效，支持故障点击确认（新故障自动复响）、多页手势滑动翻页与防误触守卫。
- **运行耗时与静默卡顿哨兵**：
  - 综合 `stateStartedAt`、`updatedAt` 与活跃 `children` 子代理最新活动时间（避免主代理等待子代理时误报）；
  - 运行中静默 `≥ 6m` 自动以温和琥珀橙标注 `疑似卡顿`（与红色故障严格区分），并在 `Mac · 值守` 与 Bot 详情置顶便于一键跳转排查。
- **右栏实时微动作**：
  - 将运行中会话的 `toolName` 实时映射为自然中文微动作（终端执行、文件读写、代码修改、检索、子代理协调、工具调用与思考生成），多路并发自动汇总。
- **工作事项两级看板、北京时间工作简报与乐观锁待拍板**：
  - 左侧主舞台与 **「Bot 会话」** 同级同占位切换 **「工作事项」** 视图：一级看板按 3×3 九宫格汇总 **未结总览** 与 **未处理 / 处理中 / 已派发 / 待核实 / 等待外部 / 受阻异常 / 待拍板 / 待确认** 8 类未结状态（同一事项可同时带多个语义标签并严格去重），二级清单支持关键词搜索、置顶持久化（`0600` 本地文件）、超时未更新（`>24h`）提醒与右侧详情穿透；
  - 内置独立 **「工作简报」** 视图，统一按 **北京时间（`Asia/Shanghai` UTC+8）** 切分 **今日 / 昨日 / 本周 / 指定日期**，清晰汇总该时段 **已完成、当日更新未结、跨期遗留与编排目标进展**；
  - 待拍板答复内置 **乐观锁防串题校验**（同时校验事项 `version`、`lastEventId`、`questionEvent` 与题目选项指纹 `questionFingerprint`），提交瞬间若题目或版本已变化，服务端直接返回 `409 Conflict` 拦截旧答复并自动刷新最新原题，避免误投递，同时支持一键切回 Mac 对应上下文。
- **OLED 长时间值守保护**：
  - 纯黑 L0 底盘、夜间/空闲自动微光模式（Ambient）、每 3 分钟 3px 零均值环形像素平移防烧屏、一键隐私遮罩与 Chrome Screen Wake Lock 屏幕常亮。

---

## 架构与安全设计

ORCA DECK 从架构层坚持 **本地优先、最小权限、零隐私外泄**：

1. **100% 本地运行，零云端上传**：
   - 服务端仅运行在你的 Mac 本机：`browser` 模式只监听本机回环（`127.0.0.1:3722`），`adb` 模式只监听当前局域网 IPv4（HTTPS `3721`）与本机回环（USB `127.0.0.1:3722`）；不连接任何第三方服务器，不收集或上传任何遥测与业务数据。
2. **零硬编码密钥，本机按需生成**：
   - 仓库内不含任何预设密码、API Key、Token、私钥或证书；
   - `adb` 模式所需 TLS 私有根 CA 与服务端证书由 `scripts/certs.sh` 在用户本机按需签发（优先 `mkcert`，回退系统 `openssl`）；`browser` 模式完全免签证书；全部运行状态、配置与证书以 `0700` / `0600` 权限保存在 `~/.config/orca-deck/`。
3. **纵深认证与严格会话隔离**：
   - **一次性直开令牌（`browser` 模式）**：`npm run open` 通过用户私有 Unix socket（`~/.config/orca-deck/admin.sock`，`0600`）签发 60 秒有效、仅限回环消费的单次令牌，访问后立即销毁并 `302` 重定向至干净首页 `/`，地址栏与历史记录不留令牌；
   - **一次性配对码**：通过本机用户私有 Unix socket 运行 `npm run manage -- pair` 生成，5 分钟过期且仅可使用一次；
   - **强会话保护**：`HttpOnly` + `SameSite=Strict`（局域网附加 `Secure` 与 `__Host-` 前缀）设备 Cookie、每会话 HMAC CSRF 校验、严格 `Host` 与 `Origin` 同源白名单、请求限流与内容安全策略（CSP）；
   - **即时撤销**：本机执行 `npm run manage -- revoke <DEVICE_ID>` 后立即销毁凭据并主动断开对应设备的 SSE 实时流。
4. **隐私遮罩**：
   - 顶栏一键开启隐私遮罩，立即隐藏 Bot 名称、事项正文、会话标题与右栏详情，适合办公桌面常亮摆放。

---

## 环境要求

- **Mac 主机**：macOS（已登录图形会话）
- **Node.js**：`>= 22.13.0`（原生内置 `node:sqlite` 免实验 flag，推荐 **Node 24**；用于只读同步 Orca 侧边栏 Bot 排序，且原生运行 TypeScript）
- **Orca App**：已安装并在本机运行（默认 CLI 路径 `/Applications/Orca.app/Contents/Resources/bin/orca`，可通过 `ORCA_BIN` 覆盖）
- **按模式附加要求**：
  - **本机浏览器模式（`browser`）**：任意现代浏览器（安装 Chrome / Edge / Chromium 时支持独立无地址栏 App 窗口），**无需 `adb`、无需证书**
  - **ADB 平板副屏模式（`adb`）**：Android 平板上的 Chrome 或 Chromium 内核浏览器（推荐 Chrome `>= 111`，完整支持 `color-mix()` 与 Wake Lock 屏幕常亮）；USB 直连需安装 `adb`（例如 `brew install --cask android-platform-tools`），无线局域网模式**无需 `adb`**

---

## 3 步快速启动与常驻部署

### 第 1 步：克隆仓库并构建

```sh
git clone https://github.com/zergee24/orca-deck.git
cd orca-deck
npm ci && npm run build
```

### 第 2 步：选择运行模式并安装常驻服务（或前台配置）

#### 方式 A：一键安装 launchd 登录自启常驻服务

```sh
bash scripts/install-launchd.sh
```

- 交互终端会自动弹出双模式选择菜单（`adb` / `browser`）；安装/重装前会自动检测缺失或过期的 `dist/` 并触发 `npm run build`（可传 `--skip-build` 跳过），同时将自定义遥测环境变量（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`ORCA_DECK_*_DIRS`）透传至 LaunchAgent 环境；
- 也支持通过参数或环境变量非交互指定模式（以下局域网 IP 示例采用 RFC 5737 保留地址 `192.0.2.10`，请替换为你的实际 `<MAC_LAN_IP>`）：

```sh
# 安装为本机浏览器模式（纯本机 http://localhost:3722，免证书、免 ADB）
bash scripts/install-launchd.sh --mode browser

# 安装为 ADB 平板副屏模式（自动探测局域网 IP、签发本地证书并启用 adb-keepalive）
bash scripts/install-launchd.sh --mode adb

# 手动指定局域网 IP：
bash scripts/install-launchd.sh --mode adb 192.0.2.10

# 仅预览生成的 plist 而不写入系统：
bash scripts/install-launchd.sh --mode browser --dry-run
```

#### 方式 B：仅配置默认模式并前台运行（不安装 LaunchAgent）

```sh
npm run setup                    # 交互选择 adb / browser 并写入 ~/.config/orca-deck/config.json（0600）
# 或非交互指定：
npm run setup -- --mode browser

# 若选择 browser 模式，直接前台启动：
npm start

# 若选择 adb 模式，先签发本地证书再前台启动：
bash scripts/certs.sh <MAC_LAN_IP>
ORCA_DECK_LAN=<MAC_LAN_IP> npm start
```

> 也可随时临时指定模式或端口启动前台进程，例如：
> `ORCA_DECK_MODE=browser ORCA_DECK_USB_PORT=3732 npm start` 或 `npm start -- --mode browser --port 3732`。

### 第 3 步：打开 ORCA DECK

#### 本机浏览器模式（`browser`）

```sh
npm run open
```

- 自动通过本机私有管理套接字（`~/.config/orca-deck/admin.sock`，`0600`）签发 60 秒有效、仅限回环消费的单次直开令牌；
- 浏览器访问后后端立即消费令牌，返回 `302` 重定向至干净首页 `/` 并种下 `HttpOnly + SameSite=Strict` 会话 Cookie（地址栏与历史记录均不留令牌）；
- 检测到 Chrome / Edge / Chromium 时默认以独立无地址栏 App 窗口打开，也支持以下选项：
  - `npm run open -- --app`：显式要求独立应用窗口
  - `npm run open -- --no-app`：使用 macOS 系统默认浏览器打开
  - `npm run open -- --print-only`：仅打印一次性直开链接而不拉起浏览器
- 若手动访问 `http://localhost:3722/`，原有的 `npm run manage -- pair` 一次性配对码流程依然完整可用。

#### ADB 平板副屏模式（`adb`）

```sh
npm run manage -- pair
```

在 5 分钟内于平板 Chrome 打开对应入口并输入配对码：

- **USB 自动保活直连（推荐，免装证书）**：插上 USB 线并开启平板 USB 调试，打开 `http://localhost:3722/` 完成配对（Chrome 将 `localhost` 视为安全上下文，原生支持全屏、PWA 添加到主屏与 Wake Lock 常亮）。
- **无线局域网 HTTPS**：将本机 `~/.config/orca-deck/certs/ca.crt` 传到平板并在系统设置中安装为受信任 CA 证书（建议核对脚本输出的 SHA-256 指纹），再用 Chrome 打开 `https://<MAC_LAN_IP>:3721/` 配对。

> 若 Mac 更换了局域网 IP，只需重新执行 `bash scripts/certs.sh <新MAC_LAN_IP>` 并重启常驻服务即可。

---

## 查看与切换运行模式

```sh
npm run manage -- mode           # 查看当前生效模式、持久化配置与运行中服务状态
npm run manage -- mode browser   # 将默认模式持久化切换为 browser（0600）
npm run manage -- mode adb       # 将默认模式持久化切换为 adb（0600）
```

切换后按提示重启服务即可生效（若使用 LaunchAgent 且 plist 中固定了 `ORCA_DECK_MODE`，请先卸载旧 plist 再执行对应 `--mode` 的 `bash scripts/install-launchd.sh`）。

---

## 多屏横屏适配说明

ORCA DECK 严格遵循 4/8px 空间网格与同心圆角体系，针对三类常见横屏平板分辨率深度调优（全屏均保证零整屏溢出与完整触控热区）：

| 目标设备 / 场景 | CSS 视口参考 | 适配特点 |
| --- | --- | --- |
| **Lenovo Legion Y900 等大屏 OLED 平板** | `1536×1024`（高分横屏） | 1 米远距阅读大字号排版、`20px` 外壳与 `10/12px` 同心内层圆角、顶栏并排双列额度尺与 ≥ 48px 触区 |
| **标准 16:10 横屏平板** | `1280×800` | 经典双栏分屏（左 3×2 Bot 灯墙 + 右实时控制台）、`16px` 外壳圆角、待拍板双卡折叠横幅 |
| **酷比魔方 iPlay 40 等紧凑横屏平板** | `1143×686`（280dpi） / `1000×600`（320dpi） | 自动激活紧凑横屏断点：单行顶栏不换行、Bot 卡片零裁剪、右栏零横向溢出、待拍板底部吸顶按钮始终可达 |

> 老款 Android 10/11 平板建议将 Chrome 升级至 `>= 111` 以获得完整的 `color-mix()` 语义配色与屏幕常亮能力。

---

## USB `adb` 自动保活说明（仅 `adb` 模式启用）

`browser` 模式完全跳过 `adb` 探测与保活。在 `adb` 模式下，服务内置 `AdbKeepalive` 后台巡检（每 10 秒）：

- **复用已有 `adb` server**：当本机已有 1 个或多个活跃 `adb` server（如 `5480` / `5037` 等端口）时严格保持只读探活与复用，**绝不另起竞争性守护进程、绝不 `kill-server`**，避免与 Android Studio 或其他调试工具冲突；
- **无活跃 `adb` 时安全自动拉起兜底**：仅当确认本机完全没有运行/监听中的 `adb` server 时（二次确认 + 并发锁 + 失败指数退避），自动拉起单一 `adb` 守护进程并恢复 `reverse`；端口优先顺序：`ORCA_DECK_ADB_PORT` → 本进程已记忆的外部 `adb` 端口 → 默认 `5037`；
- **仅转发已授权实体设备**：自动跳过 `emulator-*`、离线及未授权设备，自动建立并恢复 `adb reverse tcp:3722 tcp:3722`；
- **静默降级与稳健探测**：支持 `ORCA_DECK_ADB_PATH`（兼容 `ORCA_DECK_ADB_BIN`）、`PATH`、`ANDROID_HOME`、`ANDROID_SDK_ROOT` 及常见跨机安装路径；未安装 `adb` 时静默跳过，且不会把非 `ENOENT` 临时探测错误或外置卷瞬时离线误报为未安装；
- 可选环境变量：`ORCA_DECK_MODE`、`ORCA_DECK_ADB_PATH`（兼容 `ORCA_DECK_ADB_BIN`）、`ORCA_DECK_ADB_PORT`、`ORCA_DECK_ADB_SERIAL`、`ORCA_DECK_LAN`、`ORCA_DECK_LAN_PORT`、`ORCA_DECK_USB_PORT`、`ORCA_DECK_DIR`、`ORCA_BIN`、`ORCA_DECK_PROFILE_STATE_DB`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`ORCA_DECK_CODEX_DIRS`、`ORCA_DECK_AGY_DIRS`、`ORCA_DECK_CLAUDE_DIRS`、`ORCA_DECK_SIGNALS_DIR`、`ORCA_DECK_SIGNALS_EXPECTED`、`ORCA_DECK_CONTEXT_LENS`、`ORCA_DECK_ORCA_CHROME_DIR`、`ORCA_DECK_CONTEXT_WATCHER_BIN`、`ORCA_DECK_SWIFTC`。
- 手动单次建立或移除 USB 端口转发：

```sh
bash scripts/usb-connect.sh <DEVICE_SERIAL>
adb -s <DEVICE_SERIAL> reverse --remove tcp:3722
```

---

## 副屏麦克风（Remote Mic）

在无物理麦克风的 Mac（例如 Mac mini / Mac Studio）上，可借助桌面旁的 Android 平板副屏（或浏览器传入 `?mic=1`）充当低延迟远场麦克风，通过官方签名的 **BlackHole 2ch** 虚拟音频设备注入 macOS 标准 CoreAudio 输入，供语音输入或语音控制软件直接识别：

- **零第三方 npm 依赖**：服务端内置纯 TypeScript RFC 6455 WebSocket（`/api/mic/stream`）与原生 Swift CoreAudio 音频桥（`native/orca-deck-audio-sink.swift`，首次按需自动使用 `swiftc -O` 编译缓存至 `~/.config/orca-deck/bin/`）。
- **隐私与零驻留设计**：麦克风默认永远关闭（`OFF`），仅在用户点击顶栏 **MIC 胶囊** 后采集远场语音（启用回声消除、降噪、自动增益）；再次点击关闭后立即释放平板硬件麦克风并退出 Mac 音频桥子进程，空闲时 **0 进程驻留、0 CPU 占用**。
- **绝不修改默认音频输出**：配置脚本与音频桥仅操作目标虚拟输入设备，不改动你的 DAC、耳机或音箱默认输出设备。

### 启用步骤

1. 在 Mac 安装官方签名开源虚拟声卡 **BlackHole 2ch**：
   ```sh
   brew install blackhole-2ch
   # 或前往官方页面下载安装包：https://existential.audio/blackhole/
   ```
2. 检测虚拟麦并将其设为 macOS 默认输入（不改默认输出）：
   ```sh
   npm run setup:mic -- --set-default-input
   ```
3. 在平板副屏（`adb` 模式自动显示，或 `browser` 模式访问 `http://localhost:3722/?mic=1`）点击顶栏 **MIC** 胶囊即可一键切换长开 / 静音。
   - 如需指定自定义虚拟设备名，可设置环境变量 `ORCA_DECK_MIC_DEVICE`（默认仅匹配 `BlackHole 2ch` / `BlackHole` 虚拟双工设备）。

---

## 通用态势引擎（Deck Signals · 通道 A）

左主舞台提供同级等宽三视图：**`BOT | 事项 | 态势`**。`态势` 视图通过本地文件目录（纯通道 A，无 HTTP 写入接口）汇聚外部巡检与健康信号，按「太平静默、有事亮灯、防假绿」呈现：

- **实时信号目录**：`~/.config/orca-deck/signals/*.json`（可通过 `ORCA_DECK_SIGNALS_DIR` 覆写，目录可选）。生产者建议采用原子写入（先写 `.tmp.<pid>` 再 `rename`）。
- **应有信号预期清单（防缺失假绿）**：`~/.config/orca-deck/signals.expected.json`（可通过 `ORCA_DECK_SIGNALS_EXPECTED` 覆写，文件可选）。凡清单中声明但信号目录中缺失 `<id>.json` 的信号，服务端自动生成 `effectiveStatus: "stale"` 告警卡（`从未上报或信号文件缺失`）。
- **时钟主动超期与工作日放宽**：服务端追踪最近的 `nextExpiryAt` 并结合周期重算，在 `updatedAt + staleAfterSec * 1000` 到达后自动降级为 `stale` 并广播 SSE（不依赖文件变更）。设置 `"activeDays": "weekdays"` 时，周六、周日及周一上午（12:00 前）自动放宽 48 小时以防周末误报。
- **时间戳与安全边界**：
  - `updatedAt` 须为毫秒量级安全整数（`>= 1_000_000_000_000`）且不得超前当前时间 5 分钟以上，否则强制降级为 `unknown` 并提示「时间戳异常」；
  - 单文件上限 `256 KB`、最多 `32` 个信号文件、拒绝符号链接逃逸目录；单文件损坏仅生成该 `id` 的隔离 `unknown` 异常卡，不影响其余正常信号；
  - 字段服务端自动截断防溢出：`title` ≤ 24 字、`group` ≤ 8 字、`headline` ≤ 40 字、`metric.label` ≤ 8 字、`metric.value` ≤ 12 字符、`alert.text` ≤ 60 字；
  - `deepLink` 仅允许 `http(s)://` 与 `orca://` 协议，点击统一经服务端在 Mac 侧唤起打开（`POST /api/open-link`），绝不在平板浏览器直接弹出；
  - 仅 `effectiveStatus === "error"` 累加到顶栏「故障」KPI 读数（`warn` / `stale` / `unknown` 不计入故障红灯），左主舞台永不自动强制切换 Tab。

### 信号文件与预期清单模板

信号文件示例（`~/.config/orca-deck/signals/example-patrol.json`）：

```json
{
  "id": "example-patrol",
  "group": "巡检",
  "title": "核心链路巡检",
  "status": "ok",
  "headline": "全部探针正常，延迟平稳",
  "updatedAt": 1766040000000,
  "staleAfterSec": 72000,
  "activeDays": "daily",
  "priority": 80,
  "itemNumber": 100,
  "deepLink": "https://example.invalid/dashboard",
  "metrics": [
    { "label": "可用率", "value": "99.9%", "delta": "+0.1%", "tone": "ok" },
    { "label": "P95 延迟", "value": "142ms", "tone": "neutral" }
  ],
  "alerts": []
}
```

预期清单模板（`~/.config/orca-deck/signals.expected.json`，空清单为 `[]`）：

```json
[
  {
    "id": "example-patrol",
    "group": "巡检",
    "title": "核心链路巡检",
    "staleAfterSec": 72000,
    "activeDays": "daily",
    "itemNumber": 100,
    "priority": 80
  }
]
```

---

## 活体第二大脑（Context Lens · V0.3）

当你正在 Mac 上阅读 PR、排查文档或浏览知识图谱时，右侧栏会自动从本机 Orca 事项、会话、Deck Signals 态势与 Orca Chrome 知识图谱中检索高置信度关联卡片，做到「手边看什么、副屏就浮出对应记忆」，同时确保零打扰与严格隐私隔离：

- **原生事件驱动、零第三方依赖**：由 `native/orca-deck-context-watcher.swift` 监听 `NSWorkspace` 焦点切换、AX 窗口标题变化与锁屏通知（首次按需通过 `swiftc -O` 自动编译缓存至 `~/.config/orca-deck/bin/`）；仅在有活跃客户端连接时运行，所有副屏断开后自动退出，零后台驻留。
- **零 Token 本机脱敏匹配**：纯本地确定性规则匹配（规范化 URL、GitHub PR / GitLab MR、事项号、标题/关键词共现与只读 Orca Chrome SQLite），**零大模型 Token 消耗、零外网请求**。
- **P1–P4 右栏仲裁与防闪烁状态机**：
  - 优先级严格遵守 `P1（用户主动选中的详情 / 钉住）` > `P2（待拍板需要决策）` > `P3（Context Lens 活体第二大脑）` > `P4（Mac · 值守待命）`；有待拍板事项时仅在右栏顶部固定槽显示温和入口胶囊，绝不抢占当前待拍板表单；
  - 内置 `3s` 进入防抖、同实体滞后防重刷、`20s` 最短驻留与 `10s` 离场宽限，并支持随时一键 **「钉住」** 或 **「暂停随动」**。

### 隐私与安全边界

1. **严格应用白名单**：仅响应三类工作窗口——Google Chrome、Orca Chrome（通用匹配 `orca-chrome` bundleId）与飞书独立文档窗口（自动过滤飞书主聊天窗口）；**绝不监听**微信、企业微信、Slack、终端、密码管理器及其他任何非白名单应用。
2. **无痕与锁屏即清**：自动识别并忽略 Chrome 无痕（Incognito）窗口；检测到 macOS 锁屏（`com.apple.screenIsLocked`）瞬间立即清空全部匹配状态并停止感知。
3. **原始上下文绝不离机、绝不外发**：原始窗口标题、完整 URL、Query 参数与 Hash 片段仅在服务端本机内存中用于匹配，**永不写入日志、永不经 SSE / HTTP 下发至平板或浏览器前端**；前端只收到脱敏后的来源应用名、匹配原因标签与已存在本机实体的关联摘要卡片。

### 启用与权限指引

- **默认启用 / 全局关闭**：Context Lens 默认随服务自动启用；如需彻底禁用（不编译也不启动原生助手），可在环境变量中设置：
  ```sh
  ORCA_DECK_CONTEXT_LENS=0
  ```
- **Orca Chrome（免权限开箱即用）**：无需任何系统辅助功能授权，自动只读探测本机 `~/Library/Application Support/orca-chrome`（可通过 `ORCA_DECK_ORCA_CHROME_DIR` 覆盖数据目录）。
- **Google Chrome 与飞书独立文档（可选系统授权）**：
  1. 在 macOS **「系统设置 → 隐私与安全性 → 辅助功能」** 中勾选运行 ORCA DECK 服务的宿主进程（如终端应用或 `node` 宿主），即可通过事件驱动实时感知窗口标题切换；
  2. 如需获取 Google Chrome 当前标签页 URL 以提升 PR / 文档精准命中率，在系统首次弹窗提示时允许 **「自动化 → Google Chrome」**（仅在 Chrome 已处于前台时探测，绝不主动唤醒已关闭的浏览器）；
  3. 未授予上述权限时系统自动安全降级，不影响其他全部功能（右栏底部仅显示可一键关闭的温和提示）。

---

## 升级指南

拉取新版本代码后，请同步更新依赖、重新编译前端 `dist/` 并重启服务：

```sh
git pull && npm ci && npm run build
```

- **使用 LaunchAgent 常驻服务时**：执行下方重启命令生效（若需重装服务，`bash scripts/install-launchd.sh` 也会自动检测过期或缺失的 `dist/` 并触发 `npm run build`；如需跳过可传 `--skip-build`）：
  ```sh
  launchctl kickstart -k "gui/$(id -u)/com.orca-deck"
  ```
- **前台运行时**：停止旧进程后重新执行 `npm start`（启动时若检测到 `dist/` 过期也会自动输出升级提示）。
- 刷新浏览器/平板页面后，Service Worker 会自动切换到最新壳版本并清理旧缓存。

---

## 常用维护命令

默认 LaunchAgent label 为 `com.orca-deck`（可通过 `ORCA_DECK_LAUNCHD_LABEL` 自定义）：

```sh
# 查看服务运行状态
launchctl print "gui/$(id -u)/com.orca-deck" | grep -E 'state =|pid =|last exit code'

# 查看实时运行日志
tail -f ~/.config/orca-deck/logs/stdout.log ~/.config/orca-deck/logs/stderr.log

# 重启常驻服务
launchctl kickstart -k "gui/$(id -u)/com.orca-deck"

# 卸载常驻服务
launchctl bootout "gui/$(id -u)/com.orca-deck" 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.orca-deck.plist

# 本机管理命令（通过 ~/.config/orca-deck/admin.sock）
npm run open                         # 本机浏览器一键直开（等同 npm run manage -- open / bash scripts/open-browser.sh）
npm run setup                        # 交互/非交互选择并持久化默认运行模式
npm run manage -- mode [adb|browser] # 查看或切换默认运行模式
npm run manage -- status             # 查看当前运行中服务的模式、端口与 PID
npm run manage -- pair               # 生成新的一次性配对码（使旧码立即失效）
npm run manage -- list               # 查看已配对设备与设备 ID
npm run manage -- revoke <DEVICE_ID> # 撤销指定设备并立即断开其 SSE 连接
```

---

## 开发与验证

```sh
npm run build         # TypeScript 类型检查 + Vite 生产构建
npm test              # 服务端、遥测、滑动手势与前端状态核心单测
npm run test:browser  # 无界面 Chrome 多分辨率端到端回归（可设 DECK_TEST_CHROME）
```

## v0.4 远程 Relay 副屏自托管指南

Relay 是独立的第三条通道，在两种 Mac 运行模式下均默认关闭。启用后 Mac 主动连出，公网只需开放自托管站点的 HTTPS 和 WSS。USB、LAN 和本机管理套接字均留在 Mac。

### 准备中继

1. 在可信构建机上执行 `npm ci && npm run build`。将 `dist/`、`package.json`、`relay/index.ts` 和 `server/ws.ts` 按原目录放到服务器的 `/opt/orca-deck`。中继只使用 Node 内置模块，建议使用最新 Node 22 LTS 补丁版或 Node 24。
2. 在服务器准备仅管理员可读的 `/etc/orca-deck-relay.env`（0600）。文件只需一行 `ORCA_RELAY_HOST_SECRET=<随机值>`。用密码管理器生成至少 32 字节随机值并以 base64url 表示，将同一值安全交给 Mac 管理者。避免将值放进命令行、URL、镜像或日志。
3. 选用 [systemd 模板](deploy/relay/orca-deck-relay.service)，或在仓库根目录从已构建的前端制作单阶段非 root 容器。容器端口仅映射到回环地址。

```sh
docker build -f deploy/relay/Dockerfile -t orca-deck-relay .
docker run --rm --read-only --env-file /etc/orca-deck-relay.env \
  -p 127.0.0.1:8787:8787 orca-deck-relay
```

4. 选用 [Caddy](deploy/relay/Caddyfile.example) 或 [Nginx](deploy/relay/nginx-relay.conf.example)，将示例域名换成自己的专用域名。服务和容器模板启用了 `ORCA_RELAY_TRUST_PROXY=1`，因此代理必须覆盖 X-Real-IP，外部不得直连 Node。手动启动可用 `npm run relay`，默认只监听回环地址的 8787 端口，默认使用直连 IP。确认 `GET /healthz` 只返回 `{"ok":true}`。

### 在 Mac 配对

启动本版本的 Deck 后，在 Mac 的 zsh 终端运行以下命令。首次设置从标准输入读取主机密钥。Mac 通过本机私有管理套接字即时生效。

```sh
read -rs 'secret?Relay host secret '
printf '%s' "$secret" | npm run manage -- relay setup https://deck.example.org
unset secret
npm run manage -- relay status
npm run manage -- relay pair
```

等到 `online` 为真，用平板或手机浏览器扫描终端二维码（生成二维码需要系统 Swift 工具链）。配对链接默认 5 分钟内单次有效，可用 `npm run manage -- relay pair --ttl 30m` 指定有效期（1 至 30 整分钟）。重新生成会使上一个码失效。请勿录屏或分享。浏览器进入后清除地址栏片段，顶栏显示 **RELAY · E2EE** 即已认证。可将该站点添加到主屏幕。

- `npm run manage -- relay devices` 列出授权设备。按配对时间和 ID 核对后，用 `npm run manage -- relay revoke <id>` 撤销。
- `npm run manage -- relay off` 关闭出站连接并撤销全部远程设备，保留站点设置和钥匙串条目。需要恢复时重新 setup、pair。离线设备需等下次连接到该 Mac 才能接收撤销通知，也可手动清除站点存储。
- 连不上时按顺序检查健康端点、代理升级头、主机密钥、两端时钟和 `relay status`。断线期间提交的答复请到 Orca 核对回执，客户端不会自动重发。更换服务器或静态壳来源前先执行 off。
- 顶栏 MIC 需要用户授权，点击切换长开与静音。加密 PCM 经 Mac MicBridge 输出到已安装的 BlackHole 2ch。已有采音会话时远程开启会被拒绝。离开页面、断开、撤销后需要手动再次开启。
- 远程不启用窗口感知，不提供 Mac 切换或打开链接操作。小屏详情的「切换到 Orca」仅在点击时请求本设备已授权的 `orca://`，HTTPS 态势链接也在本设备打开。拉起结果取决于本机 App 注册和浏览器许可。

### 信任边界与验证

中继可见匿名路由、握手、流量大小和时间。配对片段携带临时 P-256 公钥和单次口令，双方按方向校验 HMAC 后通过 ECDH、HKDF-SHA256 派生密钥。重连使用新的挑战、时间戳和双向认证。业务和 PCM 使用分向 AES-256-GCM 密钥，校验会话、严格递增序号和认证标签。每个 deck 最多八个客户端，单帧上限 512 KiB。只在自己控制的 HTTPS 域名上托管可信前端，能替换网页脚本的管理员仍可读到浏览器解密后的内容。

Mac 的 `config.json` 只增加 `relay.enabled/url/deckId`。主机密钥和本机包装密钥默认保存在 macOS 钥匙串，设备主密钥加密后保存在 0600 的 `relay-keys.json`。浏览器在 IndexedDB 中保留不可导出的 CryptoKey。隔离测试可同时为 Deck 进程设置 `ORCA_RELAY_HOST_SECRET` 与 `ORCA_RELAY_MASTER_KEY`（32 字节随机值的无填充 base64url），并用单独的 `ORCA_DECK_DIR`。

`npm test` 覆盖协议和权限。执行 `npm run build` 后运行 `npm run test:browser`，可通过 `DECK_RELAY_SCREENSHOTS` 指定匿名截图目录。浏览器测试使用真实 WebCrypto、临时中继、模拟 Orca 数据与发送回执、Chromium 虚拟采音、真实 MicBridge 和替代 CoreAudio 的管道接收器。硬件播放、手机 App 拉起与公网部署需在各自环境另行验证。

## License

[MIT](./LICENSE) © 2026 zergee24
