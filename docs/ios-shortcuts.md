# iOS / iPadOS 接入（快捷指令）

iOS 沙盒不允许任何 App 在后台读取"当前前台应用"，所以 iOS 没有 agent。
这里改用系统自带的「快捷指令 → 自动化 → App」：App **打开**时上报，App **关闭**时上报离线。

## 1. 服务端配置

`.env` 里给每台 iOS 设备加一个 platform 为 `ios` 的 token（iPhone、iPad 各一个）：

```env
DEVICE_TOKEN_3=随机token3:my-iphone:我的iPhone:ios
DEVICE_TOKEN_4=随机token4:my-ipad:我的iPad:ios

# 可选：没收到关闭事件时，多少分钟后视为离线 / 该段按多少分钟结算，默认 60
IOS_IDLE_MINUTES=60
# 可选：收到关闭事件时，单次会话按真实时长计入的上限，默认 240
IOS_MAX_SESSION_MINUTES=240
# 可选：时间线宽容度，短于多少秒的段不单独显示，默认 30，设 0 关闭
IOS_MIN_SEGMENT_SECONDS=30
```

> 仓库自带的 compose 已透传 `DEVICE_TOKEN_1` ~ `DEVICE_TOKEN_6`、`IOS_IDLE_MINUTES` 和 `IOS_MAX_SESSION_MINUTES`；
> 如果用的是自己写的 compose，记得同样透传。官方镜像不包含本改动，需要用本仓库 `docker compose build`。

### iOS 设备的行为差异

| | 其他平台 | iOS |
|---|---|---|
| 上报方式 | agent 每 60 秒心跳 | App 打开/关闭时触发 |
| 离线判定 | 1 分钟无上报 | `IOS_IDLE_MINUTES` 无上报，或收到匹配的离线上报 |
| 时间线 | 间隔 > 2 分钟视为离开，该段记 1 分钟 | 以关闭事件结束：按真实时长计入，上限 `IOS_MAX_SESSION_MINUTES`；<br>没有关闭事件（切到别的 App 或之后再无事件）：`IOS_IDLE_MINUTES` 内整段计入，超出按该值封顶 |
| 去重 | 10 秒窗口去重 | 不去重（每次打开都是会话边界），相邻同应用段合并 |
| 跨午夜 | 按日界线切分 | 同左（如 23:55 打开、00:05 关闭，两天各记 5 分钟） |
| 快速切换 | — | 短于 `IOS_MIN_SEGMENT_SECONDS`（默认 30 秒）的已结束段不显示；前后是同一 App 时合并（微信 → B站 3 秒 → 微信 ⇒ 一整段微信）。只影响时间线，面板「当前在用」立即更新，原始记录不删 |

## 2. 上报接口

`POST /api/report`，请求头 `Authorization: Bearer <token>`，JSON body：

**App 打开：**

```json
{ "app_id": "原神", "timestamp": "2026-12-03T18:00:01+08:00" }
```

- `timestamp`（**推荐**）：触发时间，ISO 8601 字符串，与服务器时间相差 ±5 分钟内才采用，否则按收到时间记录。
  快捷指令可能乱序或延迟送达（例如同一 App 快速关闭又重开，旧的"关闭"比新的"打开"晚到），
  服务端靠它丢弃早于当前会话的旧事件。不传也能用，但乱序时无法纠正。
- `window_title` 不用传。
- 可选 `extra`：`{ "battery_percent": 80, "battery_charging": false }`。
  注意每次上报会整体覆盖 extra，想一直显示电量就每次都带上。

**App 关闭：**

```json
{ "app_id": "原神", "offline": true }
```

- 只有设备当前显示的应用就是 `原神`、且关闭时间不早于这次打开时才会置为离线，否则忽略（返回 `ignored: true`）。
- 玩得比 `IOS_IDLE_MINUTES` 久时，面板会先因超时显示离线；之后收到的关闭事件仍会被接受，时间线按真实时长补齐（不超过 `IOS_MAX_SESSION_MINUTES`）。
  这是为了处理切换 App 时"A 关闭"晚于"B 打开"到达、以及同一 App 快速重开的情况。关闭同样建议带 `timestamp`。
- 早于当前会话的"打开"会补进时间线历史，但不覆盖当前状态（返回 `stale: true`）。
- 服务端写库失败时返回 `503`（`retryable: true`），可以在快捷指令里重试一次。
- `app_id` 传 `"*"` 表示无条件离线，适合「睡眠专注模式开启」这类自动化。

## 3. 快捷指令

### 3.1 建一个「LD 上报」快捷指令

1. 新建快捷指令，在详细信息里打开「接收输入」，类型选「文本」。
2. 添加「文本」动作，内容填 `快捷指令输入`（变量）。
3. 添加「获取 URL 内容」：
   - URL：`https://你的域名/api/report`
   - 方法：`POST`
   - 头部：`Authorization` = `Bearer 你的token`
   - 请求体：`JSON`，加一个文本字段 `app_id` = `快捷指令输入`
   - 再加一个文本字段 `timestamp`：先用「当前日期」→「格式化日期」（日期格式选 **ISO 8601**，勾选包含时间），填它的结果
   - （可选）加字典字段 `extra`，里面放数字字段 `battery_percent` = 「获取电池电量」的结果

### 3.2 建一个「LD 离线」快捷指令

和上面一样，只是 JSON 里再加一个布尔字段 `offline` = `是`。

### 3.3 建自动化

对每个想展示的 App：

1. 自动化 → 新建 → **App** → 选择该 App → 勾选「**已打开**」→ 选「**立即运行**」，关闭「运行时通知」。
   动作：「运行快捷指令」→「LD 上报」，输入填该 App 的名字（例如 `原神`）。
2. 再建一条同一个 App 的「**已关闭**」自动化 → 「LD 离线」，输入填同一个名字。

输入的名字就是面板上显示的名字。也可以填 bundle id（如 `com.8bit.bitwarden`），
银行、密码管理器、两步验证等私密应用无论填名字还是 bundle id 都会匿名成「私密应用」。想换名字或配文案，在自定义映射 JSON 的 `ios` 段里按这个名字匹配：

```json
{ "ios": { "原神": { "statusText": "正在提瓦特冒险喵~" } } }
```

### 3.4 推荐的补充自动化

- **睡眠 / 勿扰专注模式开启** → 「LD 离线」，输入 `*`。
- **连接 / 断开充电器** → 上报一次，顺便刷新电量。

## 4. 已知局限

- 只有建了自动化的 App 会上报。
- 锁屏、熄屏没有官方触发器。停在某个 App 里锁屏，面板会继续显示它，直到 `IOS_IDLE_MINUTES` 超时；
  之后再回到这个 App 并关掉它，这段锁屏时间也会被算进使用时长（不超过 `IOS_MAX_SESSION_MINUTES`）。
- 「获取当前播放的歌曲」只能读 Apple Music。
