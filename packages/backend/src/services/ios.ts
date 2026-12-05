// iOS / iPadOS 设备的特殊处理。
//
// iOS 沙盒不允许后台读取前台应用，只能靠「快捷指令 → 自动化 → App 打开/关闭」
// 事件触发上报。因此 iOS 设备没有每 60 秒一次的心跳：
//   - 离线判定不能沿用 1 分钟超时，否则打开 App 一分钟后就显示离线；
//   - 时间线不能把 >2 分钟的间隔当作设备离开，否则玩一小时只记 1 分钟。
// 取而代之：iOS 用 IOS_IDLE_MINUTES 作为超时，并支持 App 关闭时的显式离线上报。
//
// 两个时长：
//   IOS_IDLE_MINUTES        没收到关闭事件时，多久后视为离线 / 该段按多久结算（默认 60）
//   IOS_MAX_SESSION_MINUTES 收到关闭事件时，会话按真实时长计入的上限（默认 240）。
//                           iOS 锁屏不触发任何自动化，"挂着 App 锁屏"与"一直在玩"
//                           分不清，上限防止忘关的会话把时长撑爆；超出则按 IDLE 结算。

const MAX_MINUTES = 24 * 60;

function parseMinutes(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    console.warn(`[ios] ${name}="${raw}" 非法，使用默认 ${fallback}`);
    return fallback;
  }
  return Math.min(Math.floor(n), MAX_MINUTES);
}

/** iOS 设备最后一次上报后多久视为离线（分钟）。 */
export const IOS_IDLE_MINUTES = parseMinutes("IOS_IDLE_MINUTES", 60);
export const IOS_IDLE_MS = IOS_IDLE_MINUTES * 60 * 1000;

/** 有显式关闭事件时，单个会话按真实时长计入的上限（分钟），不小于 IDLE。 */
export const IOS_MAX_SESSION_MINUTES = Math.max(
  parseMinutes("IOS_MAX_SESSION_MINUTES", 240),
  IOS_IDLE_MINUTES
);
export const IOS_MAX_SESSION_MS = IOS_MAX_SESSION_MINUTES * 60 * 1000;

/**
 * 时间线宽容度（秒）：iOS 短于此时长的已结束段不单独显示，前后同一 App 时合并。
 * 快速切换（微信 → B站 3 秒 → 微信）不再留下碎片。只影响时间线展示，原始记录不动。
 * 设为 0 关闭。
 */
function parseSeconds(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.warn(`[ios] ${name}="${raw}" 非法，使用默认 ${fallback}`);
    return fallback;
  }
  return Math.min(Math.floor(n), 3600);
}
export const IOS_MIN_SEGMENT_SECONDS = parseSeconds("IOS_MIN_SEGMENT_SECONDS", 30);

/**
 * App 关闭后，设备过多久才显示离线（秒，默认 30，0 为立即）。只影响面板上的在线状态，
 * 时间线仍在关闭时刻结束这一段。期间又打开别的 App 就一直保持在线，不会闪一下离线。
 * 无条件离线（*，锁屏 / 睡眠）不受影响，立即离线。
 */
const OFFLINE_GRACE_DEFAULT = 30;
parseSeconds("IOS_OFFLINE_GRACE_SECONDS", OFFLINE_GRACE_DEFAULT); // 启动时检查一次，非法值在此告警
export function iosOfflineGraceMs(): number {
  const raw = process.env.IOS_OFFLINE_GRACE_SECONDS;
  const n = raw === undefined || raw === "" ? OFFLINE_GRACE_DEFAULT : Number(raw);
  if (!Number.isFinite(n) || n < 0) return OFFLINE_GRACE_DEFAULT * 1000;
  return Math.min(Math.floor(n), 3600) * 1000;
}
export const IOS_MIN_SEGMENT_MS = IOS_MIN_SEGMENT_SECONDS * 1000;

/**
 * 离线标记的 app_id。写入 activities 表仅用于给时间线上一段"封口"，
 * 对外接口（时间线 segments、recent_activities）一律过滤掉。
 */
export const OFFLINE_MARKER_APP_ID = "__offline__";

export function isOfflineMarker(appId: string | undefined | null): boolean {
  return appId === OFFLINE_MARKER_APP_ID;
}

/** 无条件离线（锁屏 / 睡眠专注模式，app_id 为 *）的离线标记 match_key */
export const UNCONDITIONAL_CLOSE_KEY = "*";

/**
 * 切换 App 时"关 A"与"开 B"两条自动化几乎同时触发，快捷指令的时间戳只到秒，
 * "关 A"可能比"开 B"晚一两秒。在这个容差内，A 的关闭仍归属 A（见 sessions.ts）。
 */
export const IOS_SWITCH_JITTER_MS = 10_000;
