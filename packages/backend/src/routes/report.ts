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
  findSameEvent,
  getDedupedActivity,
  getFirstOpenFrom,
  setDeviceOffline,
  scheduleDeviceOffline,
  db,
} from "../db";
import {
  IOS_MAX_SESSION_MS,
  OFFLINE_MARKER_APP_ID,
  UNCONDITIONAL_CLOSE_KEY,
  iosOfflineGraceMs,
} from "../services/ios";
import { SessionTracker, loadEventsAt, loadReplayAfter, loadReplayBefore } from "../services/sessions";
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

  // ── 事件顺序与归属（iOS 快捷指令的打开 / 关闭事件可能乱序、重复、迟到）──
  //
  // 事件时间：快捷指令带的 timestamp（ISO 8601，±5 分钟内）优先，否则服务器收到时间。
  // 1. 确定顺序：started_at → 同一时刻"关闭"先于"打开" → 写入顺序（db.ts EVENT_ORDER_*）。
  // 2. 关闭事件关的是哪一次打开，由 services/sessions.ts 的 SessionTracker 决定——
  //    时间线用的是同一套规则，两边对同一串事件的理解必须一致。找到了就在历史里
  //    给那次会话封口；只有那次会话正是设备当前会话时，才改设备状态。
  //    → 迟到的关闭（下一个 App 已经打开）也能把上一段的真实时长补回来。
  // 3. 关闭事件（含 *）一律存下来，即使此刻对应不上任何打开：之后补到的、更早的
  //    打开要靠它才知道自己已经结束了（关闭先于自己的打开送达、* 之后补到的打开、
  //    新设备的第一条请求就是 *）。
  //    一条"打开"如何影响设备当前状态：
  //      - 早于当前会话的打开时间 → 只补进历史（stale）；
  //      - 否则它就是最新的会话，覆盖当前状态；但若把它前后的事件按共用规则重放，
  //        它已被某条更晚的关闭结束（关闭先送达、或之后有 *），设备随即置为离线
  //        （closed）——不能显示在线。
  // 4. 同一时刻、同一应用、同类的事件已存在 → 重试，幂等返回。
  const eventMs = new Date(startedAt).getTime();
  const state = getDeviceState.get(device.device_id) as DeviceState | null;
  const toMs = (iso?: string) => (iso ? new Date(iso).getTime() : NaN);
  const openedMs = toMs(state?.opened_at);

  /** 某条历史事件 / 设备状态是否就是这个应用（match_key 优先；旧数据退回比较 app_id） */
  const sameApp = (rec: { match_key?: string; app_id: string } | null | undefined): boolean => {
    if (!rec) return false;
    if (rec.match_key) return rec.match_key === matchKey;
    return effectiveAppId !== "private" && rec.app_id.toLowerCase() === effectiveAppId.toLowerCase();
  };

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

  // 关闭 App 结束了设备当前会话：iOS 等宽限期过了才显示离线（期间打开别的 App 就不会闪离线），
  // 宽限期从关闭事件的时刻算起；其他平台有心跳，立即离线。
  const goOffline = (closedAtMs: number) => {
    const graceMs = device.platform === "ios" ? iosOfflineGraceMs() : 0;
    const at = closedAtMs + graceMs;
    if (graceMs > 0 && at > Date.now()) {
      scheduleDeviceOffline.run(new Date(at).toISOString(), device.device_id);
    } else {
      setDeviceOffline.run(new Date().toISOString(), device.device_id);
    }
  };

  if (body.offline === true) {
    const now = new Date().toISOString();

    // 无条件离线（锁屏 / 睡眠专注模式）
    //   - 总是写离线标记（即使设备此刻已离线、甚至还没有状态行）：之后补到的、早于它
    //     的打开在重放时会被它结束，只进历史，时间线也在它这里截止。
    //   - 它能结束的会话有限制（见 services/sessions.ts）：已超过 IOS_IDLE_MINUTES 的
    //     会话不会被它延长到 * 的时刻。
    //   - 只有设备当前在线、且晚于当前会话打开时间时才把设备置为离线。与当前会话的
    //     打开同一时刻时，按"同一时刻先关闭、再打开"，它关的是上一个会话。
    if (appId === UNCONDITIONAL_CLOSE_KEY) {
      if (findSameEvent.get(device.device_id, startedAt, UNCONDITIONAL_CLOSE_KEY, 1)) {
        return Response.json({ ok: true, duplicate: true });
      }
      const endsCurrent =
        !!state && !!state.is_online && !(Number.isFinite(openedMs) && eventMs <= openedMs);
      try {
        db.transaction(() => {
          insertMarker(UNCONDITIONAL_CLOSE_KEY);
          if (endsCurrent) setDeviceOffline.run(now, device.device_id);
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

    // 它关的是哪一次打开：把早于它的事件、同一时刻已有的事件和它自己按时间顺序
    // 重放一遍，看它落在哪次打开上（与时间线同一套规则，见 services/sessions.ts）。
    // 同一时刻的事件要算进来：点开随即划掉时，它关的正是同一秒的那次打开。
    // 它自己排在同一时刻已有事件之后（写入顺序，同 EVENT_ORDER_ASC 的 id 次序）。
    const self = {
      id: Number.MAX_SAFE_INTEGER,
      device_id: device.device_id,
      device_name: device.device_name,
      platform: device.platform,
      app_id: OFFLINE_MARKER_APP_ID,
      app_name: "",
      window_title: "",
      display_title: "",
      started_at: startedAt,
      created_at: "",
      match_key: matchKey,
    } as ActivityRecord;
    const atSameInstant = loadEventsAt(device.device_id, startedAt);
    const replay = [
      ...loadReplayBefore(device.device_id, startedAt),
      ...atSameInstant.filter((e) => e.app_id === OFFLINE_MARKER_APP_ID),
      self,
      ...atSameInstant.filter((e) => e.app_id !== OFFLINE_MARKER_APP_ID),
    ];
    const tracker = new SessionTracker();
    tracker.feed(replay);
    const opener = tracker.closedBy.get(self)?.event;
    // 缺少 match_key 的旧数据：规则里按"匹配"处理，这里再按 app_id 核对一次
    if (!opener || (!opener.match_key && !sameApp(opener))) {
      // 此刻对应不上：iOS 照样存下来。它自己的打开可能还在路上（关闭先送达），
      // 打开补到时重放会和它配对，那次打开就不会显示在线。
      // 其他平台有心跳、不存在"打开晚到"，暂存只会让无关的标记截断别的会话。
      if (device.platform === "ios") {
        try {
          insertMarker(matchKey);
        } catch (e: any) {
          console.error("[report] Offline update error:", e.message);
          return retryableError();
        }
      }
      return Response.json({ ok: true, ignored: true });
    }
    const openerMs = new Date(opener.started_at).getTime();
    if (eventMs - openerMs > IOS_MAX_SESSION_MS) {
      // 超过会话上限：不改设备状态。但标记照样存下（iOS）：它真正的打开可能
      // 还在路上——上次用这个 App 已超时，这次重开的打开晚于关闭送达，回放时
      // 关闭会和这次打开配对，而不是被当成上一次的超长会话丢掉。
      // 时间线里若它最终配给了那次超长会话，仍按超时结算（timeline.ts）。
      if (device.platform === "ios") {
        try {
          insertMarker(matchKey);
        } catch (e: any) {
          console.error("[report] Offline update error:", e.message);
          return retryableError();
        }
      }
      return Response.json({ ok: true, ignored: true });
    }

    // 那次打开是不是设备的当前会话
    // opened_at 为空（迁移也无法确认的旧状态）时，退回判断：这次打开就是设备最近一次打开
    const isCurrentSession =
      !!state &&
      sameApp(state) &&
      (state.opened_at
        ? state.opened_at === opener.started_at
        : !getFirstOpenFrom.get(device.device_id, opener.started_at, opener.id ?? -1));

    try {
      db.transaction(() => {
        insertMarker(matchKey);
        if (isCurrentSession && state!.is_online) goOffline(eventMs);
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
    matchKey,
  ] as const;
  const stateArgsFor = (openedAt: string) => [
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
    openedAt,
  ] as const;
  const stateArgs = stateArgsFor(startedAt);

  if (device.platform === "ios") {
    // 重试：同一时刻同一应用的打开已记录
    if (findSameEvent.get(device.device_id, startedAt, matchKey, 0)) {
      return Response.json({ ok: true, duplicate: true });
    }
    // 活动记录与设备状态放进同一事务，失败整体回滚并让快捷指令重试。
    // 先写入这条打开，再把它前后的事件按共用规则重放（见上方第 3 条），
    // 决定它是否覆盖当前状态。
    let isStaleOpen = false;
    let closedLater = false;
    let closedAtMs = 0;
    let unconditionalAfter = false;
    try {
      db.transaction(() => {
        const inserted = insertIosEvent.run(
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
        const ownId = Number(inserted.lastInsertRowid);
        const events = [
          ...loadReplayBefore(device.device_id, startedAt),
          ...loadReplayAfter(device.device_id, startedAt, ownId),
        ];
        const tracker = new SessionTracker();
        const sessions = tracker.feed(events);
        for (const [event, session] of sessions) {
          if (event.id === ownId && session.closedAtMs !== null) {
            closedLater = true;
            closedAtMs = session.closedAtMs;
          }
        }
        // 这次打开之后、下一次打开之前出现过无条件离线 *（锁屏 / 睡眠）：设备已经离线，
        // 立即生效、不等宽限期。* 可能直接结束了这次打开，也可能晚于结束它的普通关闭
        // （打开 → 关闭 → *，打开最后送达）——两种情况都一样。时间线不受影响，
        // 这一段仍在结束它的那条关闭处截止。同一时刻的 * 排在打开之前，属于上一个会话。
        const ownIndex = events.findIndex((e) => e.id === ownId);
        for (const e of events.slice(ownIndex + 1)) {
          if (e.app_id !== OFFLINE_MARKER_APP_ID) break; // 下一次打开
          if (e.match_key === UNCONDITIONAL_CLOSE_KEY) {
            unconditionalAfter = true;
            break;
          }
        }
        isStaleOpen = Number.isFinite(openedMs) && eventMs < openedMs;
        if (!isStaleOpen) {
          upsertDeviceState.run(...stateArgs);
          if (unconditionalAfter) setDeviceOffline.run(new Date().toISOString(), device.device_id);
          else if (closedLater) goOffline(closedAtMs);
        }
      })();
    } catch (e: any) {
      console.error("[report] iOS report error:", e.message);
      return retryableError();
    }
    return Response.json(
      isStaleOpen
        ? { ok: true, stale: true }
        : closedLater || unconditionalAfter
          ? { ok: true, closed: true }
          : { ok: true }
    );
  }

  // Insert activity — window_title is NEVER stored (privacy: empty string)
  // opened_at 必须指向活动表里真实存在的那条打开：关闭事件靠它确认"关的是当前会话"。
  // 被 10 秒窗口去重时这次没有落库，改指向窗口里已有的那条。
  let openedAt = startedAt;
  try {
    const inserted = insertActivity.run(...activityArgs);
    if (inserted.changes === 0) {
      const existing = getDedupedActivity.get(device.device_id, effectiveAppId, titleHash, timeBucket) as
        | { started_at: string }
        | null;
      if (existing) openedAt = existing.started_at;
    }
  } catch (e: any) {
    // Log but don't expose internals
    if (!e.message?.includes("UNIQUE constraint")) {
      console.error("[report] DB insert error:", e.message);
    }
  }

  // Always update device state (even if activity was deduped)
  try {
    upsertDeviceState.run(...stateArgsFor(openedAt));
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
