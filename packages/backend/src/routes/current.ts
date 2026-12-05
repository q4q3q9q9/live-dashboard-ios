import { getAllDeviceStates, getRecentActivities } from "../db";
import type { DeviceState, ActivityRecord } from "../types";
import { visitors } from "../services/visitors";
import { toPublicApp } from "../services/app-mapper";
import { isConfiguredDeviceId } from "../middleware/auth";

// Prepare records for public API: strip window_title, parse extra JSON
function preparePublicDevices(devices: DeviceState[]) {
  const nowIso = new Date().toISOString();
  return devices.map(({ window_title, extra, match_key, opened_at, offline_after, closed_at, closed_all_at, ...rest }) => {
    // 计划离线时间已到：定时任务最多每分钟才跑一次，这里按时刻即时判断
    if (rest.is_online && offline_after && offline_after <= nowIso) rest.is_online = 0;
    let parsedExtra: Record<string, unknown> = {};
    try {
      parsedExtra = extra ? JSON.parse(extra) : {};
    } catch {
      // Malformed JSON — ignore
    }
    // 库里的 app_name 是写入时解析好的结果（可能来自客户端 label 兜底），
    // 这里回传给解析链：映射表命中则以最新映射为准，未命中则沿用它。
    // 私密应用的 app_id / display_title 在这里统一抹掉（历史数据可能仍是原始 ID）
    return {
      ...rest,
      ...toPublicApp(rest.app_id, rest.platform, rest.app_name, rest.display_title),
      extra: parsedExtra,
    };
  });
}

function stripWindowTitle<T extends { window_title?: string; match_key?: string }>(
  records: T[]
): Omit<T, "window_title" | "match_key">[] {
  return records.map(({ window_title, match_key, ...rest }) => {
    const appId = "app_id" in rest && typeof rest.app_id === "string" ? rest.app_id : "";
    const platform = "platform" in rest && typeof rest.platform === "string" ? rest.platform : "";
    const storedName = "app_name" in rest && typeof rest.app_name === "string" ? rest.app_name : undefined;
    const title = "display_title" in rest && typeof rest.display_title === "string" ? rest.display_title : "";
    return {
      ...rest,
      ...toPublicApp(appId, platform, storedName, title),
    };
  });
}

export function handleCurrent(clientIp: string, userAgent?: string): Response {
  visitors.heartbeat(clientIp, userAgent);

  const devices = (getAllDeviceStates.all() as DeviceState[]).filter((device) =>
    isConfiguredDeviceId(device.device_id)
  );
  const recentActivities = (getRecentActivities.all() as ActivityRecord[]).filter((activity) =>
    isConfiguredDeviceId(activity.device_id)
  );

  return Response.json({
    devices: preparePublicDevices(devices),
    recent_activities: stripWindowTitle(recentActivities),
    server_time: new Date().toISOString(),
    viewer_count: visitors.getCount(),
  });
}
