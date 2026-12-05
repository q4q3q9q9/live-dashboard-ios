import { authenticateToken } from "../middleware/auth";
import { resolveAppMeta, resolveHostAppLabel } from "../services/app-mapper";
import { isNSFW } from "../services/nsfw-filter";
import { isSecretApp, processDisplayTitle, SECRET_APP_NAME } from "../services/privacy-tiers";
import {
  canReportActivity,
  insertActivity,
  insertIosEvent,
  upsertDeviceState,
  hmacTitle,
  getDeviceState,
  getEventsBefore,
  findSameEvent,
  setDeviceOffline,
  setDeviceClosedAt,
  setDeviceClosedAllAt,
  db,
} from "../db";
import { IOS_MAX_SESSION_MS, OFFLINE_MARKER_APP_ID, UNCONDITIONAL_CLOSE_KEY } from "../services/ios";
import { SessionTracker } from "../services/sessions";
import type { ActivityRecord, DeviceState } from "../types";
import { invalidBody, isJsonObject } from "../services/body";

const MAX_TITLE_LENGTH = 256;
// 与自定义映射的 key 上限一致；进程名 / 包名 / bundle id 远小于此
const MAX_APP_ID_LENGTH = 160;
// 关闭事件确定归属时回看的事件条数（规则最多涉及最近两次打开和其间的标记）
const SESSION_LOOKBACK = 20;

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

  // ── 事件顺序与归属（iOS 快捷指令的打开 / 关闭事件可能乱序、重复、迟到）──
  //
  // 事件时间：快捷指令带的 timestamp（ISO 8601，±5 分钟内）优先，否则服务器收到时间。
  // 1. 确定顺序：started_at → 同一时刻"关闭"先于"打开" → 写入顺序（db.ts EVENT_ORDER_*）。
  // 2. 关闭事件关的是哪一次打开，由 services/sessions.ts 的 SessionTracker 决定——
  //    时间线用的是同一套规则，两边对同一串事件的理解必须一致。找到了就在历史里
  //    给那次会话封口；只有那次会话正是设备当前会话时，才改设备状态。
  //    → 迟到的关闭（下一个 App 已经打开）也能把上一段的真实时长补回来。
  // 3. 设备记录最近一次打开 / 关闭的事件时间（opened_at / closed_at / closed_all_at）。
  //    早于当前会话打开时间的"打开"属于已结束的会话：只补进历史，不改状态。
  //    早于最近一次关闭的"打开"，只有和被关闭的是同一个 App 时才算旧事件（关闭后
  //    重试旧的打开请求，不能让关掉的 App 复活）。换成别的 App 时不能这么判：切换
  //    App 时两条自动化几乎同时触发，"关 A"的时间戳可能比"开 B"晚一秒且先送达，
  //    那样 B 会被当成旧事件，设备卡在离线、B 的时长整段丢失。
  //    无条件离线（*，锁屏 / 睡眠专注模式）对整台设备生效：早于它的任何"打开"都是旧事件。
  // 4. 同一时刻、同一应用、同类的事件已存在 → 重试，幂等返回。
  const eventMs = new Date(startedAt).getTime();
  const state = getDeviceState.get(device.device_id) as DeviceState | null;
  const toMs = (iso?: string) => (iso ? new Date(iso).getTime() : NaN);
  const openedMs = toMs(state?.opened_at);
  const closedMs = toMs(state?.closed_at);
  const closedAllMs = toMs(state?.closed_all_at);

  /** 某条历史事件 / 设备状态是否就是这个应用（match_key 优先；旧数据退回比较 app_id） */
  const sameApp = (rec: { match_key?: string; app_id: string } | null | undefined): boolean => {
    if (!rec) return false;
    if (rec.match_key) return rec.match_key === matchKey;
    return effectiveAppId !== "private" && rec.app_id.toLowerCase() === effectiveAppId.toLowerCase();
  };

  const isStaleOpen =
    (Number.isFinite(openedMs) && eventMs < openedMs) ||
    (Number.isFinite(closedMs) && eventMs < closedMs && sameApp(state)) ||
    (Number.isFinite(closedAllMs) && eventMs < closedAllMs);

  const insertMarker = (key: string) =>
    insertIosEvent.run(
      device.device_id,
      device.device_name,
      device.platform,
      OFFLINE_MARKER_APP_ID,
      "",
      "",
      `offline:${crypto.randomUUID()}`,
      Math.floor(Date.now() / 10000),
      startedAt,
      key
    );

  if (body.offline === true) {
    const now = new Date().toISOString();

    // 无条件离线（锁屏 / 睡眠专注模式）
    //   - 它的事件时间总是记下来（closed_all_at）：即使设备此刻已经离线（App 已关闭、
    //     或已超时），之后补到的、早于它的"打开"也只能进历史，不能让设备重新上线。
    //   - 只有设备当前、仍在线、且晚于当前会话打开时间的会话才被它结束（写离线标记、
    //     改状态）。与当前会话的打开同一时刻时，按"同一时刻先关闭、再打开"的约定，
    //     它关的是上一个会话，当前会话保持在线——与时间线的排序一致，与送达顺序无关。
    //     设备已超时离线时也不写标记：否则时间线会把那一段一直延长到 * 的时刻。
    if (appId === UNCONDITIONAL_CLOSE_KEY) {
      if (findSameEvent.get(device.device_id, startedAt, UNCONDITIONAL_CLOSE_KEY, 1)) {
        return Response.json({ ok: true, duplicate: true });
      }
      const endsCurrent =
        !!state && !!state.is_online && !(Number.isFinite(openedMs) && eventMs <= openedMs);
      try {
        db.transaction(() => {
          setDeviceClosedAllAt.run(startedAt, device.device_id);
          if (endsCurrent) {
            insertMarker(UNCONDITIONAL_CLOSE_KEY);
            setDeviceOffline.run(now, device.device_id);
            setDeviceClosedAt.run(startedAt, device.device_id);
          }
        })();
      } catch (e: any) {
        console.error("[report] Offline update error:", e.message);
        return retryableError();
      }
      return Response.json(endsCurrent ? { ok: true, offline: true } : { ok: true, ignored: true });
    }

    // 重试：同一时刻同一应用的关闭已记录
    if (findSameEvent.get(device.device_id, startedAt, matchKey, 1)) {
      return Response.json({ ok: true, duplicate: true });
    }

    // 它关的是哪一次打开：把严格早于它的最近几条事件按时间顺序重放一遍，
    // 再看这条关闭落在哪次打开上（与时间线同一套规则，见 services/sessions.ts）
    const before = (
      getEventsBefore.all(device.device_id, startedAt, SESSION_LOOKBACK) as ActivityRecord[]
    ).reverse();
    const tracker = new SessionTracker();
    tracker.feed(before);
    const target = tracker.findTarget(device.device_id, matchKey, eventMs);
    const opener = target?.event;
    // 缺少 match_key 的旧数据：规则里按"匹配"处理，这里再按 app_id 核对一次
    if (!opener || (!opener.match_key && !sameApp(opener))) {
      return Response.json({ ok: true, ignored: true });
    }
    const openerMs = new Date(opener.started_at).getTime();
    if (eventMs - openerMs > IOS_MAX_SESSION_MS) {
      // 超过会话上限：时间线反正按离线超时结算，标记没有意义
      return Response.json({ ok: true, ignored: true });
    }

    // 那次打开是不是设备的当前会话
    const isCurrentSession = !!state && sameApp(state) && state.opened_at === opener.started_at;

    try {
      db.transaction(() => {
        insertMarker(matchKey);
        if (isCurrentSession) {
          if (state!.is_online) setDeviceOffline.run(now, device.device_id);
          setDeviceClosedAt.run(startedAt, device.device_id);
        }
      })();
    } catch (e: any) {
      console.error("[report] Offline update error:", e.message);
      return retryableError();
    }
    return Response.json(
      isCurrentSession && state!.is_online ? { ok: true, offline: true } : { ok: true, closed: true }
    );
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
    // 重试：同一时刻同一应用的打开已记录
    if (findSameEvent.get(device.device_id, startedAt, matchKey, 0)) {
      return Response.json({ ok: true, duplicate: true });
    }
    // 活动记录与设备状态放进同一事务，失败整体回滚并让快捷指令重试。
    // 早于当前会话 / 最近一次关闭的"打开"只补进历史，不覆盖当前状态。
    try {
      db.transaction(() => {
        insertIosEvent.run(
          device.device_id,
          device.device_name,
          device.platform,
          effectiveAppId,
          appName,
          displayTitle,
          titleHash,
          timeBucket,
          startedAt,
          matchKey
        );
        if (!isStaleOpen) upsertDeviceState.run(...stateArgs);
      })();
    } catch (e: any) {
      console.error("[report] iOS report error:", e.message);
      return retryableError();
    }
    return Response.json(isStaleOpen ? { ok: true, stale: true } : { ok: true });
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
