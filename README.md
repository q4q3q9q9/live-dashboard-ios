# Live Dashboard

实时设备活动仪表盘 — 公开展示你正在使用的应用，拥有二次元风格 UI 和隐私优先设计。

在线演示（原项目）：https://now.monikadream.homes/

> 🍎 **关于本仓库**：这是 [Monika-Dream/live-dashboard](https://github.com/Monika-Dream/live-dashboard) 的 fork，
> 在原项目基础上增加了 **iOS / iPadOS 支持**（通过系统「快捷指令」上报），并修复了若干问题、调整了部分前端交互。
> 改动汇总见下文 [本 Fork 的改动](#本-fork-的改动)；其余内容与原项目一致。

> 🤖 **用 AI 帮你部署？** 把 [AI_README.md](AI_README.md) 喂给你的 AI 助手——那是专门写给 AI 读的部署手册，含环境变量真源表、部署自检清单和全部真实用户踩坑的排查表。

## 截图

**日间模式（设备在线）**

![日间模式](docs/preview-main-light.png)

**夜间模式（设备离线）**

![夜间模式](docs/preview-main-dark.png)

## 特色

- 猫耳装饰的视觉小说风格对话框 + 中文戏剧化活动描述
- 飘落的樱花花瓣动画，夜间自动切换萤火主题
- 四级隐私系统（SHOW / BROWSER / HIDE / SECRET）——银行、密码管理器等私密应用整应用匿名化，只留时长不留痕
- 多面板聚合：环境变量配置好友的仪表盘，一个页面切换围观（只读代理，不暴露任何管理接口）
- 自定义应用映射：挂载一个 JSON 文件即可新增/覆盖应用名与文案，无需改代码重构建
- 系统托盘常驻 + AFK 检测（看视频/听歌时自动豁免）
- 音乐检测（Spotify、QQ音乐、网易云等）
- 健康数据同步：Health Connect（Android）、Apple 健康（经 Health Auto Export 推送）
- 多设备多平台支持（Windows / macOS / Linux / Android / iOS·iPadOS 快捷指令）

## 快速开始

```bash
# 1. 生成密钥
TOKEN=$(openssl rand -hex 16)
SECRET=$(openssl rand -hex 32)

# 2. 启动
docker run -d --name live-dashboard \
  -p 3000:3000 \
  -v dashboard_data:/data \
  -e HASH_SECRET=$SECRET \
  -e DEVICE_TOKEN_1=$TOKEN:my-pc:MyPC:windows \
  ghcr.io/q4q3q9q9/live-dashboard-ios:latest

# 3. 打开 http://localhost:3000
echo "Token: $TOKEN  ← Agent 配置用"
```

详细部署说明（docker-compose、VPS + Nginx + HTTPS）见 [Wiki - 快速部署](https://github.com/Monika-Dream/live-dashboard/wiki/快速部署)。

> ⚠️ **本 fork 用自己的镜像** `ghcr.io/q4q3q9q9/live-dashboard-ios:latest`（`main` 每次更新自动构建）。
> 不要用原项目镜像 `ghcr.io/monika-dream/live-dashboard`：它**不包含**本 fork 的改动（例如不认识 `ios` 平台，对应的 token 会被跳过）。
> 用 compose 部署时以仓库里的 `docker-compose.example.yml` 为模板（已指向本 fork 镜像）；想从源码构建，用仓库根目录的 `docker-compose.yml`（`docker compose up -d --build`）。

## Agent 下载

从 [GitHub Releases](https://github.com/Monika-Dream/live-dashboard/releases) 下载对应平台的客户端：

| 平台 | 下载文件 | 配置指南 |
|------|---------|---------|
| Windows | `live-dashboard-agent.exe` | [Wiki - Windows Agent](https://github.com/Monika-Dream/live-dashboard/wiki/Agent-配置-Windows) |
| macOS | `live-dashboard-agent-macos.zip` | [Wiki - macOS Agent](https://github.com/Monika-Dream/live-dashboard/wiki/Agent-配置-macOS) |
| Android | `live-dashboard.apk` | [Wiki - Android App](https://github.com/Monika-Dream/live-dashboard/wiki/Agent-配置-Android) |
| Linux | `live-dashboard-agent-linux` | [`linux-source` 分支 README](https://github.com/Monika-Dream/live-dashboard/tree/linux-source/agents/linux#readme) |
| iOS / iPadOS | 无需安装（系统「快捷指令」） | [docs/ios-shortcuts.md](docs/ios-shortcuts.md) |

## 主题

| 分支 | 风格 | 说明 |
|------|------|------|
| `main` | 经典和风 | 暖粉色系、猫耳气泡框、樱花花瓣 |
| `redesign/blossom-letter` | 花信 · 文艺书卷 | OKLCH 暖纸色、双栏布局、AI 每日总结 |
| `redesign/pixel-room` | 像素房间 | 像素风 + 日夜切换（开发中） |

## 分支结构

| 分支 | 内容 |
|------|------|
| `main` | 后端 + 前端 + Docker + CI |
| `windows-source` | Windows Agent 源码（Python） |
| `macos-source` | macOS Agent 源码（Python） |
| `android-source` | Android App 源码（Kotlin） |
| `linux-source` | Linux Agent 源码（Python） |

## 技术栈

| 组件 | 技术 |
|------|------|
| 后端 | Bun + TypeScript + SQLite |
| 前端 | Next.js 16 + React 19 + Tailwind CSS 4（静态导出） |
| Windows Agent | Python + Win32 API + pystray + pycaw |
| macOS Agent | Python + AppleScript + pystray |
| Android App | Kotlin + Jetpack Compose + Health Connect |
| Linux Agent | Python + X11/Wayland 分层检测 + MPRIS + pystray |
| 部署 | Docker 多阶段构建 + Nginx |

## 文档

完整文档见 [GitHub Wiki](https://github.com/Monika-Dream/live-dashboard/wiki)：

- [快速部署](https://github.com/Monika-Dream/live-dashboard/wiki/快速部署) — Docker 一键部署
- [VPS 部署指南](https://github.com/Monika-Dream/live-dashboard/wiki/VPS-部署指南) — Nginx + HTTPS
- [功能特性](https://github.com/Monika-Dream/live-dashboard/wiki/功能特性) — 完整功能列表
- [架构与项目结构](https://github.com/Monika-Dream/live-dashboard/wiki/架构与项目结构) — 架构图 + 项目树
- [隐私分级系统](https://github.com/Monika-Dream/live-dashboard/wiki/隐私分级系统) — SHOW / BROWSER / HIDE
- [API 参考](https://github.com/Monika-Dream/live-dashboard/wiki/API-参考) — 端点、请求体、响应格式
- [环境变量](https://github.com/Monika-Dream/live-dashboard/wiki/环境变量) — 配置项一览
- [安全设计](https://github.com/Monika-Dream/live-dashboard/wiki/安全设计) — 安全特性
- [自定义](https://github.com/Monika-Dream/live-dashboard/wiki/自定义) — 显示名、元数据、主题色
- [本地开发](https://github.com/Monika-Dream/live-dashboard/wiki/本地开发) — 从源码构建
- [手环/手表健康数据接入指南](docs/wearables-health-guide.md) — 小米/华为/WearOS/Apple Watch 各家路径、常见坑、故障排查
- [iOS / iPadOS 接入（快捷指令）](docs/ios-shortcuts.md) — 本 fork 新增：服务端配置、上报接口、快捷指令与自动化搭建、已知局限

## 自定义应用映射

内置映射覆盖不到的应用，用一个 JSON 文件就能补——**不用改代码、不用重新构建镜像**：

1. 把仓库根目录的 [`custom-mappings.example.json`](custom-mappings.example.json) 复制为 `custom-mappings.json`
2. 放进数据卷（Docker 部署即 `/data/custom-mappings.json`），或用环境变量 `CUSTOM_MAPPINGS_FILE` 指定任意路径
3. 重启容器生效（日志里会出现 `[custom-mappings] 已加载 N 条自定义映射`）

> 本 fork 修复：原实现在 Docker 里实际找的是 `/app/data/custom-mappings.json`，放进 `/data` 卷不会被读到；
> 现在默认读数据库同目录（即 `/data`），旧路径仍兼容。

格式（各段均可省略）：

```json
{
  "windows": { "mygame.exe": { "name": "我的游戏", "statusText": "正在打自己做的游戏喵~" } },
  "android": { "com.example.app": { "name": "某应用" } },
  "macos":   { "SomeApp": { "statusText": "正在用 SomeApp 干活喵~" } },
  "linux":   { "someapp": { "name": "某应用" } },
  "ios":     { "原神": { "statusText": "正在提瓦特冒险喵~" } },
  "statusTexts": { "微信": "正在微信上谈大生意喵~" }
}
```

- `windows` / `android` / `macos` / `linux` / `ios` 段按原始 `app_id`（进程名 / 包名，大小写不敏感）匹配
- `statusTexts` 段按映射后的应用名匹配，用来给内置应用换文案
- **与内置条目冲突时，以你的 JSON 为准**；非法条目会被跳过并在日志里提示

### 内置文案库也是 JSON

所有内置的"正在干什么喵~"文案（370+ 条精确条目 + 30+ 条关键词启发规则）都在
[`packages/backend/src/data/status-texts.json`](packages/backend/src/data/status-texts.json)，
文件顶部自带格式说明——想整体换一套人设/口癖，直接改这个文件重启即可
（Docker 部署可以 volume 挂载覆盖同路径）。只想改个别应用就用上面的 `custom-mappings.json`，它优先级更高。

### 识别不到的应用去哪了？

Android 端上报时会附带本机 `PackageManager` 查到的应用显示名（`app_label`），
后端映射表未命中时自动用它兜底——所以**任何已安装的应用都会显示正确名称**，
再配合启发式文案规则（名字里带"小说"就"正在看小说喵~"之类）给出贴切的状态文案。
内置映射表只需要维护"名称需要更好文案"的那部分应用。

想把自定义直接贡献回项目的话，改源码里的 `packages/backend/src/data/app-overrides.ts`（按 app_id 覆盖）、基础映射表 `packages/backend/src/data/app-names.json` 或文案库 `packages/backend/src/data/status-texts.json`，然后提 PR。

## 多面板聚合

想在自己的页面上同时围观朋友的仪表盘？配置 `EXTERNAL_DASHBOARDS` 环境变量（JSON 数组）即可，前端会出现面板切换器：

```bash
EXTERNAL_DASHBOARDS='[{"id":"friend1","name":"小明的面板","url":"https://now.friend.example"}]'
```

- `id` 任意唯一标识（`local` 保留给本站）；`url` 是对方站点根地址（须为 http/https）
- 数据经本站 `/api/proxy` 只读转发，浏览器不直连对方站点，也不需要对方做任何配置
- 对方站点的重定向只跟随两种：同源同路径、标准的 http→https 升级；换主机 / 换端口 / 换路径 / https 降级一律拒绝（本 fork）

## 隐私与安全

本项目的定位是"把此刻的状态公开给朋友看"，安全设计围绕"公开的只有状态，别的什么都不漏"：

- 窗口标题原文**永不落库**（仅存 HMAC-SHA256 去重哈希，`HASH_SECRET` 必填）
- 四级隐私：聊天/邮件/金融/系统工具默认隐藏标题；**银行、券商、密码管理器、验证器、政务类整应用匿名化**为"私密应用"，只保留使用时长
  - 本 fork 补充：除显示名外，还按原始标识（包名 / bundle id，如 `com.8bit.bitwarden`、`me.proton.pass.ios`）兜底识别私密应用，iOS 用 bundle id 上报时同样匿名；
    所有公开接口输出前统一匿名，启动时还会把库里残留的原始 ID（如升级前的历史数据）改写掉
- 上报鉴权用 Bearer Token（`DEVICE_TOKEN_N`），公开接口只读且不含设备令牌信息
- 多面板代理只允许白名单端点（current/timeline/health-data/config）、6 秒超时、1MB 响应上限（本 fork 改为边读边计数，超限立即中止），目标地址只能来自你自己的环境变量配置
- **运维注意**：
  - 启动时会**删除**未出现在 `DEVICE_TOKEN_N` 里的设备的全部历史（活动、状态、健康数据）。临时去掉某个 token 再重启，那台设备的历史就没了；停用设备前先备份 `/data`
  - `HASH_SECRET` 生成后不要更换：标题去重哈希和 iOS 关闭事件的应用匹配都基于它，更换后已有记录对不上（更换前已打开的会话收不到关闭，只能等超时）
- 可选 `REQUIRE_EXPLICIT_CONSENT=1`：开启后设备必须先 POST `/api/consent` 明确同意，才能上报活动/健康数据

## 本 Fork 的改动

### iOS / iPadOS 支持

iOS 沙盒不允许后台读取前台应用，因此没有 agent，改用系统「快捷指令 → 自动化 → App 打开 / 关闭」触发上报。
完整搭建步骤见 [docs/ios-shortcuts.md](docs/ios-shortcuts.md)。

- 新增平台 `ios`（iPhone、iPad 都用它）：`DEVICE_TOKEN_N=token:my-iphone:我的iPhone:ios`
- `/api/report` 新增 `offline: true`（App 关闭时上报）；`app_id: "*"` 为无条件离线（适合睡眠专注模式）
- iOS 没有心跳，离线判定与时间线结算按 iOS 的事件模型单独处理：
  - 没收到关闭事件：`IOS_IDLE_MINUTES`（默认 60）后判离线，该段按此封顶
  - 收到关闭事件：按真实时长计入，上限 `IOS_MAX_SESSION_MINUTES`（默认 240）；超时离线后到达的关闭仍会被接受
- 乱序保护：快捷指令带上 `timestamp`（ISO 8601）后，迟到的"关闭"会补到它对应的那次打开上、不影响当前状态；
  旧的"打开"只补进历史；重试请求幂等；同一时刻"关闭"排在"打开"之前（切换 App），
  但同一秒内同一 App 的打开与关闭（点开随即划掉）配成一对，不会让设备挂在线
- 时间线：跨午夜的会话按日界线切分到两天；同一 App 的重复打开会合并成一段；各 App 当天总时长按秒累加后再换算成分钟
- 快速切换宽容度：短于 30 秒的段不在时间线单独显示，前后是同一 App 时合并（面板的「当前在用」仍立即更新）
- 自定义映射 JSON 新增 `ios` 段；前端 iOS 设备显示 🍎

### 前端调整

- 打开网页时，左侧焦点自动落在**最近有上报**的设备上（在线优先），之后不再随轮询跳动；设备列表顺序不变
- 「活动 / 健康」标签常驻，健康面板展示全部设备的健康数据，不再绑定左侧选中的设备
- 设备卡片与顶部设备总览共用同一套平台图标
- 页面开着跨过午夜时，正在看「今天」会自动切到新的一天
- 离线文案按设备区分：电脑「不在电脑前」、手机「没在玩手机」、平板（设备名含 iPad / Pad / 平板）「没在玩平板」

### 问题修复

- **Health Auto Export**：同一时段重复推送时更新数值（此前会一直停留在第一次的旧值）
- **多面板代理**：不再跟随跨主机重定向，避免被引向内网地址；响应超过 1MB 立即中止，不再先整体读入内存
- **输入校验**：请求体不是 JSON 对象时返回 400（此前为 500）；`app_id` 上限 160 字符
- **在线人数**：访客 IP 不再无条件信任 `X-Real-IP`（可被伪造刷人数），见下方 `TRUSTED_IP_HEADER`
- **自定义应用映射**：放进 `/data` 卷的 `custom-mappings.json` 此前不会被读到（实际路径是 `/app/data`），已修复
- **Docker Compose**：透传 `DEVICE_TOKEN_1` ~ `DEVICE_TOKEN_6`、`CUSTOM_MAPPINGS_FILE` 及下列新环境变量（第 7 台及以上设备需在 `docker-compose.yml` 里照样补一行）
- **非 iOS 显式关闭**：同一窗口 10 秒内重复上报被去重后，`offline: true` 不再失效

### 新增环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `IOS_IDLE_MINUTES` | `60` | iOS 没收到关闭事件时，多少分钟后判离线、该段按多少分钟结算 |
| `IOS_MAX_SESSION_MINUTES` | `240` | iOS 收到关闭事件时，单次会话按真实时长计入的上限 |
| `IOS_MIN_SEGMENT_SECONDS` | `30` | iOS 时间线宽容度：短于此秒数的已结束段不单独显示，前后同一 App 时合并；`0` 关闭 |
| `IOS_OFFLINE_GRACE_SECONDS` | `30` | iOS 关闭 App 后多少秒才显示离线（期间打开别的 App 不会闪离线）；时间线仍在关闭时刻结束；`*` 不受影响；`0` 立即离线 |
| `TRUSTED_IP_HEADER` | 空 | 访客 IP 来源。默认：公网直连用对端地址，经内网反代时取 `X-Forwarded-For` 最右一项；**套了 Cloudflare 请设为 `cf-connecting-ip`** |

### 测试

```bash
cd packages/backend
bun install
bun test        # 含 iOS 会话、私密匿名化、代理、输入校验等回归测试
```

## 致谢

感谢以下社区成员的代码贡献与思路（对应代码处均有署名注释）：

- [@Steve5wutongyu6](https://github.com/Steve5wutongyu6) — macOS Agent 托盘/设置窗崩溃修复方案（PR #35），主干修复基于其思路扩展
- [@nmb1337](https://github.com/nmb1337) — Android 保活看门狗思路（PR #37）、Agent 设置窗「测试连接」交互、CI 自动构建 APK 的做法
- [@qwe5283](https://github.com/qwe5283) — 发现并修复健康数据两个关键 bug：会话型记录（睡眠/锻炼）增量同步漏报、记录被数据源修正后旧值不更新
- [@luckylaiCN](https://github.com/luckylaiCN) — Agent 打包（PyInstaller）路径兼容修复

也感谢每一位提交 issue、参与测试的朋友。

## 许可证

MIT
