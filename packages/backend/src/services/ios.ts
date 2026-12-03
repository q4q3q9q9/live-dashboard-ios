// iOS / iPadOS 设备的特殊处理。
//
// iOS 沙盒不允许后台读取前台应用，只能靠「快捷指令 → 自动化 → App 打开/关闭」
// 事件触发上报。因此 iOS 设备没有每 60 秒一次的心跳：
//   - 离线判定不能沿用 1 分钟超时，否则打开 App 一分钟后就显示离线；
//   - 时间线不能把 >2 分钟的间隔当作设备离开，否则玩一小时只记 1 分钟。
// 取而代之：iOS 用 IOS_IDLE_MINUTES 作为超时，并支持 App 关闭时的显式离线上报。

const DEFAULT_IOS_IDLE_MINUTES = 30;
const MAX_IOS_IDLE_MINUTES = 24 * 60;

function parseIdleMinutes(raw: string | undefined): number {
  if (!raw) return DEFAULT_IOS_IDLE_MINUTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    console.warn(`[ios] IOS_IDLE_MINUTES="${raw}" 非法，使用默认 ${DEFAULT_IOS_IDLE_MINUTES}`);
    return DEFAULT_IOS_IDLE_MINUTES;
  }
  return Math.min(Math.floor(n), MAX_IOS_IDLE_MINUTES);
}

/** iOS 设备最后一次上报后多久视为离线（分钟）。 */
export const IOS_IDLE_MINUTES = parseIdleMinutes(process.env.IOS_IDLE_MINUTES);
export const IOS_IDLE_MS = IOS_IDLE_MINUTES * 60 * 1000;

/**
 * 离线标记的 app_id。写入 activities 表仅用于给时间线上一段"封口"，
 * 对外接口（时间线 segments、recent_activities）一律过滤掉。
 */
export const OFFLINE_MARKER_APP_ID = "__offline__";

export function isOfflineMarker(appId: string | undefined | null): boolean {
  return appId === OFFLINE_MARKER_APP_ID;
}
