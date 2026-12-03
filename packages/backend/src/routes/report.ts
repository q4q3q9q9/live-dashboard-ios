import { authenticateToken } from "../middleware/auth";
import { resolveAppMeta, resolveHostAppLabel } from "../services/app-mapper";
import { isNSFW } from "../services/nsfw-filter";
import { isSecretApp, processDisplayTitle, SECRET_APP_NAME } from "../services/privacy-tiers";
import {
  canReportActivity,
  insertActivity,
  upsertDeviceState,
  hmacTitle,
  getDeviceState,
  getLatestActivity,
  setDeviceOffline,
  db,
} from "../db";
import { IOS_MAX_SESSION_MS, OFFLINE_MARKER_APP_ID, isOfflineMarker } from "../services/ios";
import type { ActivityRecord, DeviceState } from "../types";
import { invalidBody, isJsonObject } from "../services/body";

const MAX_TITLE_LENGTH = 256;
// 与自定义映射的 key 上限一致；进程名 / 包名 / bundle id 远小于此
const MAX_APP_ID_LENGTH = 160;

export async function handleReport(req: Request): Promise<Response> {
  // Auth
  const device = authenticateToken(req.headers.get("authorization"));
  if (!device) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!canReportActivity(device.device_id)) {
    return Response.json(
      { error: "Consent required: activity_reporting" },
      { status: 403 }
    );
  }

  // Parse body
  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!isJsonObject(body)) return invalidBody();

  const appId = typeof body.app_id === "string" ? body.app_id.trim() : "";
  if (!appId) {
    return Response.json({ error: "app_id required" }, { status: 400 });
  }
  if (appId.length > MAX_APP_ID_LENGTH) {
    return Response.json(
      { error: `app_id too long (max ${MAX_APP_ID_LENGTH})` },
      { status: 400 }
    );
  }

  // 客户端上报的本机应用显示名（如 Android PackageManager 的 label）。
  // 仅作为映射表未命中时的名称兜底，长度与内容在 resolveAppMeta 里再消毒。
  const appLabel =
    typeof body.app_label === "string" ? body.app_label.trim().slice(0, 64) : undefined;

  // Truncate window_title
  let windowTitle =
    typeof body.window_title === "string" ? body.window_title : "";
  if (windowTitle.length > MAX_TITLE_LENGTH) {
    windowTitle = windowTitle.slice(0, MAX_TITLE_LENGTH);
  }

  // Validate client timestamp (optional, used for display only)
  let startedAt: string;
  if (typeof body.timestamp === "string" && body.timestamp) {
    const ts = new Date(body.timestamp);
    const now = Date.now();
    // Accept if within ±5 minutes, otherwise use server time
    if (!isNaN(ts.getTime()) && Math.abs(ts.getTime() - now) < 5 * 60 * 1000) {
      startedAt = ts.toISOString();
    } else {
      startedAt = new Date().toISOString();
    }
  } else {
    startedAt = new Date().toISOString();
  }

  // NSFW filter - silently discard
  if (isNSFW(appId, windowTitle)) {
    return Response.json({ ok: true });
  }

  // Resolve app name（app_label 作为映射未命中时的兜底，secret 判定同样覆盖它）。
  // javaw 等宿主进程先用窗口标题识别真实身份（issue #43：JQuake 被判成 Minecraft），
  // 客户端显式上报的 app_label 优先于标题推断。
  const hostLabel = resolveHostAppLabel(appId, windowTitle);
  // || 而非 ??：app_label 为空串时也应回落到标题识别
  let { appName } = resolveAppMeta(appId, device.platform, appLabel || hostLabel);
  let effectiveAppId = appId;

  // 私密应用（银行/密码管理器等）：写入前整体匿名化，app_id/标题一概不落库。
  // "正在用某某银行"这个事实本身就是敏感信息，时长保留、内容清零。
  // resolveAppMeta 在读侧已把 secret 应用改名为 SECRET_APP_NAME，
  // 这里按结果名判断，把原始 app_id 一并抹掉。
  if (appName === SECRET_APP_NAME || isSecretApp(appName)) {
    effectiveAppId = "private";
    appName = SECRET_APP_NAME;
    windowTitle = "";
  }

  // 服务端内部的应用身份：取匿名化之前的原始 app_id 做 HMAC。
  // 两个私密应用对外都是 "private"，靠它才能区分"关闭的是不是当前这个"。
  const matchKey = hmacTitle(`app:${appId.toLowerCase()}`);

  // 显式离线（iOS「App 已关闭」自动化）。
  // 只有设备当前应用正是被关闭的那个时才生效：切 App 时 A 的"关闭"和 B 的
  // "打开"两条自动化先后顺序不保证，A 的关闭晚到不能把 B 打成离线。
  // app_id 传 "*" 则无条件离线（锁屏/睡眠专注模式等场景）。
  //
  // 乱序保护：同一 App 快速"关闭→重开"时两次会话 match_key 相同，迟到的旧关闭
  // 仅靠应用身份分不出来。用事件时间判断——早于当前会话 opened_at 的关闭
  // 属于上一个会话，忽略。需要快捷指令传 timestamp（ISO 8601）才可靠；
  // 不传则按服务器收到时间，乱序时无法纠正。
  const eventMs = new Date(startedAt).getTime();
  const state = getDeviceState.get(device.device_id) as DeviceState | null;
  const openedMs = state?.opened_at ? new Date(state.opened_at).getTime() : NaN;
  const isStale = Number.isFinite(openedMs) && eventMs < openedMs;

  if (body.offline === true) {
    let matches = appId === "*";
    if (!matches && state) {
      if (state.match_key) {
        matches = state.match_key === matchKey;
      } else {
        // 升级前写入的旧状态没有 match_key：退回比较 app_id，
        // 但 "private" 无法区分具体应用，宁可忽略也不误判离线
        matches =
          effectiveAppId !== "private" &&
          state.app_id.toLowerCase() === effectiveAppId.toLowerCase();
      }
    }
    if (!state || !matches || isStale) {
      return Response.json({ ok: true, ignored: true });
    }
    // 设备已因超时判离线时，关闭事件仍属于当前会话（长时间玩游戏的常态），
    // 要写入标记让时间线按真实时长结算。但两种情况不再接受：
    //   - 当前会话已经被显式关闭过（最近一条活动就是离线标记）；
    //   - 距本次打开已超过会话上限（时间线反正按超时结算，标记没有意义）。
    if (!state.is_online) {
      const latest = getLatestActivity.get(device.device_id) as ActivityRecord | null;
      const alreadyClosed = !latest || isOfflineMarker(latest.app_id);
      const tooLate = !Number.isFinite(openedMs) || eventMs - openedMs > IOS_MAX_SESSION_MS;
      if (alreadyClosed || tooLate || appId === "*") {
        return Response.json({ ok: true, ignored: true });
      }
    }
    const now = new Date().toISOString();
    try {
      // 离线标记（给时间线上一段封口）与设备状态必须一起成功或一起失败：
      // 否则状态已离线而标记丢失，重试会被当成 ignored，会话被算成整段超时。
      db.transaction(() => {
        insertActivity.run(
          device.device_id,
          device.device_name,
          device.platform,
          OFFLINE_MARKER_APP_ID,
          "",
          "",
          "",
          `offline:${crypto.randomUUID()}`, // 唯一值：避开 10 秒去重窗口
          Math.floor(Date.now() / 10000),
          startedAt
        );
        setDeviceOffline.run(now, device.device_id);
      })();
    } catch (e: any) {
      console.error("[report] Offline update error:", e.message);
      return retryableError();
    }
    return Response.json({ ok: true, offline: true });
  }

  // Privacy: generate display_title (safe for public), then discard raw window_title
  const displayTitle = processDisplayTitle(appName, windowTitle);

  // Dedup: HMAC hash of the original title (keyed, not reversible)
  // iOS 例外：每次上报都是一个真实的会话边界（App 打开），不是心跳，
  // 不能被 10 秒窗口去重吞掉（打开→关闭→重开会丢整段）。给唯一 hash，
  // 重复的打开事件由时间线合并相邻同应用段来消化。
  const timeBucket = Math.floor(Date.now() / 10000);
  const titleHash =
    device.platform === "ios"
      ? `ios:${crypto.randomUUID()}`
      : hmacTitle(windowTitle.toLowerCase().trim());

  // Parse extra (battery, etc.) — whitelist fields first, then serialize
  let extraJson = "{}";
  if (body.extra && typeof body.extra === "object" && !Array.isArray(body.extra)) {
    const extra: Record<string, unknown> = {};
    if (typeof body.extra.battery_percent === "number" && Number.isFinite(body.extra.battery_percent)) {
      extra.battery_percent = Math.max(0, Math.min(100, Math.round(body.extra.battery_percent)));
    }
    if (typeof body.extra.battery_charging === "boolean") {
      extra.battery_charging = body.extra.battery_charging;
    }
    const rawMusic = body.extra.music;
    if (rawMusic != null && typeof rawMusic === "object" && !Array.isArray(rawMusic)) {
      const music: Record<string, string> = {};
      if (typeof rawMusic.title === "string") music.title = rawMusic.title.slice(0, 256);
      if (typeof rawMusic.artist === "string") music.artist = rawMusic.artist.slice(0, 256);
      if (typeof rawMusic.app === "string") music.app = rawMusic.app.slice(0, 64);
      if (Object.keys(music).length > 0) {
        extra.music = music;
      }
    }
    extraJson = JSON.stringify(extra);
  }

  const activityArgs = [
    device.device_id,
    device.device_name,
    device.platform,
    effectiveAppId,
    appName,
    "", // window_title: always empty for privacy
    displayTitle,
    titleHash,
    timeBucket,
    startedAt,
  ] as const;
  const stateArgs = [
    device.device_id,
    device.device_name,
    device.platform,
    effectiveAppId,
    appName,
    "", // window_title: always empty for privacy
    displayTitle,
    new Date().toISOString(),
    extraJson,
    matchKey,
    startedAt, // opened_at
  ] as const;

  if (device.platform === "ios") {
    // iOS 每条上报都是会话边界，活动记录与设备状态必须一致：放进同一事务，
    // 失败整体回滚并让快捷指令重试。
    // 乱序到达的旧"打开"（早于当前会话）只补进历史，不覆盖当前状态。
    try {
      db.transaction(() => {
        insertActivity.run(...activityArgs);
        if (!isStale) upsertDeviceState.run(...stateArgs);
      })();
    } catch (e: any) {
      console.error("[report] iOS report error:", e.message);
      return retryableError();
    }
    return Response.json(isStale ? { ok: true, stale: true } : { ok: true });
  }

  // Insert activity — window_title is NEVER stored (privacy: empty string)
  try {
    insertActivity.run(...activityArgs);
  } catch (e: any) {
    // Log but don't expose internals
    if (!e.message?.includes("UNIQUE constraint")) {
      console.error("[report] DB insert error:", e.message);
    }
  }

  // Always update device state (even if activity was deduped)
  try {
    upsertDeviceState.run(...stateArgs);
  } catch (e: any) {
    console.error("[report] Device state update error:", e.message);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }

  return Response.json({ ok: true });
}

// 可重试错误：503 + Retry-After，快捷指令/客户端据此重发
function retryableError(): Response {
  return Response.json(
    { error: "Temporarily unavailable", retryable: true },
    { status: 503, headers: { "Retry-After": "2" } }
  );
}
