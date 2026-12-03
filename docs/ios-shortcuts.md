# iOS / iPadOS 接入（快捷指令）

iOS 沙盒不允许任何 App 在后台读取"当前前台应用"，所以 iOS 没有 agent。
这里改用系统自带的「快捷指令 → 自动化 → App」：App **打开**时上报，App **关闭**时上报离线。

## 1. 服务端配置

`.env` 里给每台 iOS 设备加一个 platform 为 `ios` 的 token（iPhone、iPad 各一个）：

```env
DEVICE_TOKEN_3=随机token3:my-iphone:我的iPhone:ios
DEVICE_TOKEN_4=随机token4:my-ipad:我的iPad:ios

# 可选：iOS 最后一次上报后多少分钟视为离线，默认 30
IOS_IDLE_MINUTES=30
```

> 仓库自带的 compose 已透传 `DEVICE_TOKEN_1` ~ `DEVICE_TOKEN_6` 和 `IOS_IDLE_MINUTES`；
> 如果用的是自己写的 compose，记得同样透传。官方镜像不包含本改动，需要用本仓库 `docker compose build`。

### iOS 设备的行为差异

| | 其他平台 | iOS |
|---|---|---|
| 上报方式 | agent 每 60 秒心跳 | App 打开/关闭时触发 |
| 离线判定 | 1 分钟无上报 | `IOS_IDLE_MINUTES` 无上报，或收到匹配的离线上报 |
| 时间线 | 间隔 > 2 分钟视为离开，该段记 1 分钟 | 间隔 ≤ `IOS_IDLE_MINUTES` 整段计入；超出、或之后再无事件，则按该值封顶 |
| 去重 | 10 秒窗口去重 | 不去重（每次打开都是会话边界），相邻同应用段合并 |

## 2. 上报接口

`POST /api/report`，请求头 `Authorization: Bearer <token>`，JSON body：

**App 打开：**

```json
{ "app_id": "原神" }
```

- `timestamp` 不用传，服务端按收到请求的时间记录。
- `window_title` 不用传。
- 可选 `extra`：`{ "battery_percent": 80, "battery_charging": false }`。
  注意每次上报会整体覆盖 extra，想一直显示电量就每次都带上。

**App 关闭：**

```json
{ "app_id": "原神", "offline": true }
```

- 只有设备当前显示的应用就是 `原神` 时才会置为离线，否则忽略（返回 `ignored: true`）。
  这是为了处理切换 App 时"A 关闭"晚于"B 打开"到达的情况。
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
   - （可选）加字典字段 `extra`，里面放数字字段 `battery_percent` = 「获取电池电量」的结果

### 3.2 建一个「LD 离线」快捷指令

和上面一样，只是 JSON 里再加一个布尔字段 `offline` = `是`。

### 3.3 建自动化

对每个想展示的 App：

1. 自动化 → 新建 → **App** → 选择该 App → 勾选「**已打开**」→ 选「**立即运行**」，关闭「运行时通知」。
   动作：「运行快捷指令」→「LD 上报」，输入填该 App 的名字（例如 `原神`）。
2. 再建一条同一个 App 的「**已关闭**」自动化 → 「LD 离线」，输入填同一个名字。

输入的名字就是面板上显示的名字。想换名字或配文案，在自定义映射 JSON 的 `ios` 段里按这个名字匹配：

```json
{ "ios": { "原神": { "statusText": "正在提瓦特冒险喵~" } } }
```

### 3.4 推荐的补充自动化

- **睡眠 / 勿扰专注模式开启** → 「LD 离线」，输入 `*`。
- **连接 / 断开充电器** → 上报一次，顺便刷新电量。

## 4. 已知局限

- 只有建了自动化的 App 会上报。
- 锁屏、熄屏没有官方触发器。停在某个 App 里锁屏，面板会继续显示它，直到 `IOS_IDLE_MINUTES` 超时。
- 「获取当前播放的歌曲」只能读 Apple Music。
