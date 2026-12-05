import {
  getActivityBefore,
  getActivityFrom,
  getTimelineByRange,
  getTimelineByRangeAndDevice,
} from "../db";
import type { ActivityRecord, TimelineSegment } from "../types";
import { getConfiguredDeviceIds, isConfiguredDeviceId } from "../middleware/auth";
import { getUtcDayRange, parseTimezoneOffset } from "../services/date-range";
import { toPublicApp } from "../services/app-mapper";
import {
  IOS_IDLE_MS,
  IOS_MAX_SESSION_MS,
  IOS_MIN_SEGMENT_MS,
  isOfflineMarker,
} from "../services/ios";

export function handleTimeline(url: URL): Response {
  const date = url.searchParams.get("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return Response.json(
      { error: "date parameter required (YYYY-MM-DD)" },
      { status: 400 }
    );
  }

  // Browser timezone offset in minutes (e.g. -480 for UTC+8).
  const tzOffsetMinutes = parseTimezoneOffset(url.searchParams.get("tz"));
  if (tzOffsetMinutes === null) {
    return Response.json({ error: "invalid tz offset" }, { status: 400 });
  }

  const dayRange = getUtcDayRange(date, tzOffsetMinutes);
  if (!dayRange) {
    return Response.json({ error: "invalid date" }, { status: 400 });
  }

  const deviceId = url.searchParams.get("device_id");

  if (deviceId && !isConfiguredDeviceId(deviceId)) {
    return Response.json({ date, segments: [], summary: {} });
  }

  const dayStartMs = new Date(dayRange.start).getTime();
  const dayEndMs = new Date(dayRange.end).getTime();

  let activities = deviceId
    ? (getTimelineByRangeAndDevice.all(
        deviceId,
        dayRange.start,
        dayRange.end,
      ) as ActivityRecord[])
    : (getTimelineByRange.all(dayRange.start, dayRange.end) as ActivityRecord[]);

  // 跨日会话：当天的事件看不到"昨天的打开"和"明天的关闭"。每台设备再补读
  // 日界线两侧各一条相邻事件，先按完整会话算段，最后再按当天范围裁剪。
  // （iOS 一段可长达 IOS_IDLE_MINUTES，23:55 打开、00:05 关闭应两天各记 5 分钟；
  // 有心跳的平台跨日段本就很短，裁剪后同样更准确。）
  const deviceIds = deviceId ? [deviceId] : getConfiguredDeviceIds();
  for (const id of deviceIds) {
    const prev = getActivityBefore.get(id, dayRange.start) as ActivityRecord | null;
    const next = getActivityFrom.get(id, dayRange.end) as ActivityRecord | null;
    if (prev) activities.push(prev);
    if (next) activities.push(next);
  }
  // 与数据库查询同一套顺序（见 db.ts EVENT_ORDER_ASC）：started_at → 同一时刻
  // 关闭先于打开 → 写入顺序。ISO 字符串（统一 toISOString 生成）按字典序即时间序。
  activities.sort((x, y) => {
    if (x.started_at !== y.started_at) return x.started_at < y.started_at ? -1 : 1;
    const xm = isOfflineMarker(x.app_id) ? 0 : 1;
    const ym = isOfflineMarker(y.app_id) ? 0 : 1;
    if (xm !== ym) return xm - ym;
    return (x.id ?? 0) - (y.id ?? 0);
  });

  activities = activities.filter((activity) => isConfiguredDeviceId(activity.device_id));

  // 离线标记只能给"同一个 App 的那次打开"封口。关闭事件在写入时对应的是当时
  // 最近的打开，但之后可能补进一条时间更早的别的 App 的打开（切换 App 时
  // "关 A"的时间戳比"开 B"晚一秒、且先送达）。按时间排序后，A 的标记落在 B
  // 之后，若照样当作 B 的结束，B 只剩一两秒、再被宽容度吸收掉。
  // 这类标记丢弃即可：A 那一段已经由 B 的打开结束了。
  // 无条件离线（*）以及缺少 match_key 的旧数据保持原样。
  const lastOpenByDevice = new Map<string, ActivityRecord>();
  activities = activities.filter((a) => {
    if (!isOfflineMarker(a.app_id)) {
      lastOpenByDevice.set(a.device_id, a);
      return true;
    }
    const open = lastOpenByDevice.get(a.device_id);
    if (!open || !a.match_key || a.match_key === "*" || !open.match_key) return true;
    return a.match_key === open.match_key;
  });

  // Build timeline segments with duration
  // Gap threshold: if time between two consecutive activities exceeds this,
  // the device was likely offline (sleep/shutdown). Agent heartbeats every 60s,
  // so a 2-minute gap means the device went away.
  // iOS 没有心跳（只在 App 打开/关闭时上报）：
  //   - 下一条是显式关闭（离线标记）：会话按真实时长计入，上限 IOS_MAX_SESSION_MINUTES；
  //   - 否则（切到别的 App、或之后再无事件）：间隔在 IOS_IDLE_MINUTES 内整段计入，
  //     超出按 IDLE 封顶，与离线判定保持一致。
  const GAP_THRESHOLD_MS = 2 * 60 * 1000;
  const gapPolicy = (platform: string, nextIsClose: boolean) =>
    platform === "ios"
      ? nextIsClose
        ? { threshold: IOS_MAX_SESSION_MS, cap: IOS_IDLE_MS }
        : { threshold: IOS_IDLE_MS, cap: IOS_IDLE_MS }
      : { threshold: GAP_THRESHOLD_MS, cap: 60_000 };

  // Find the next activity for every device in one reverse pass. The former
  // nested forward search was O(n²) for interleaved device timelines.
  const nextStartedAt = new Array<string | null>(activities.length).fill(null);
  const nextIsClose = new Array<boolean>(activities.length).fill(false);
  const nextByDevice = new Map<string, ActivityRecord>();
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i];
    if (!activity) continue;
    const next = nextByDevice.get(activity.device_id);
    nextStartedAt[i] = next?.started_at ?? null;
    nextIsClose[i] = !!next && isOfflineMarker(next.app_id);
    nextByDevice.set(activity.device_id, activity);
  }

  // 先按完整会话算出每段的 [startMs, endMs]，裁剪放到最后
  const nowMs = Date.now();
  const spans: Span[] = [];
  // iOS：每个设备最后一个输出段，用于合并相邻同应用段（重复的"打开"事件）
  const lastIosSpan = new Map<string, Span>();
  for (let i = 0; i < activities.length; i++) {
    const a = activities[i];
    if (!a) continue;
    // 离线标记只用来给上一段封口（已通过 nextStartedAt 生效），本身不成段
    if (isOfflineMarker(a.app_id)) continue;
    // 私密应用对外统一为 private（历史数据可能仍是原始 ID）；合并也按对外 ID 进行
    const pub = toPublicApp(a.app_id, a.platform, a.app_name, a.display_title);
    let endedAt = nextStartedAt[i] ?? null;

    const startMs = new Date(a.started_at).getTime();
    if (isNaN(startMs)) continue; // skip malformed timestamps

    let endMs = endedAt ? new Date(endedAt).getTime() : startMs;
    if (isNaN(endMs)) endMs = startMs;

    // If the gap to the next activity exceeds the threshold, the device was
    // offline in between. Cap this segment's end to 1 minute after its start
    // (approximate last heartbeat window) instead of spanning the full gap.
    const gap = gapPolicy(a.platform, nextIsClose[i] ?? false);
    if (endedAt && endMs - startMs > gap.threshold) {
      endMs = startMs + gap.cap;
      endedAt = new Date(endMs).toISOString();
    }

    // iOS 的最后一段（之后再没有任何事件）：没收到关闭事件，就按超时点结算；
    // 还没到超时点则视为进行中（ended_at=null），时长算到现在。
    // 其他平台有心跳，最后一段天然很短，保持原逻辑。
    if (!endedAt && a.platform === "ios") {
      const idleEnd = startMs + IOS_IDLE_MS;
      if (nowMs >= idleEnd) {
        endMs = idleEnd;
        endedAt = new Date(endMs).toISOString();
      } else {
        endMs = Math.max(startMs, nowMs);
      }
    }

    // iOS：与上一段同应用且首尾相接（中间没有关闭/离线）→ 合并成一段
    if (a.platform === "ios") {
      const prev = lastIosSpan.get(a.device_id);
      if (prev && prev.seg.app_id === pub.app_id && prev.seg.ended_at === a.started_at) {
        prev.seg.ended_at = endedAt;
        prev.endMs = endMs;
        continue;
      }
    }

    const span: Span = {
      startMs,
      endMs,
      platform: a.platform,
      seg: {
        app_name: pub.app_name,
        app_id: pub.app_id,
        status_text: pub.status_text,
        display_title: pub.display_title,
        started_at: a.started_at,
        ended_at: endedAt,
        duration_minutes: 0,
        device_id: a.device_id,
        device_name: a.device_name,
      },
    };
    spans.push(span);
    if (a.platform === "ios") lastIosSpan.set(a.device_id, span);
  }

  const visibleSpans = IOS_MIN_SEGMENT_MS > 0 ? absorbShortIosSpans(spans, IOS_MIN_SEGMENT_MS) : spans;

  // 按当天 [dayStart, dayEnd) 裁剪：完全落在当天之外的段丢弃，
  // 跨界的段把起止截到日界线上，时长按截后的区间计算。
  const segments: TimelineSegment[] = [];
  for (const { seg, startMs, endMs } of visibleSpans) {
    if (startMs >= dayEndMs) continue; // 明天的段（补读的相邻事件）
    if (startMs < dayStartMs && endMs <= dayStartMs) continue; // 昨天就结束了
    const clipStart = Math.max(startMs, dayStartMs);
    const clipEnd = Math.min(endMs, dayEndMs);
    if (clipStart !== startMs) seg.started_at = new Date(clipStart).toISOString();
    if (clipEnd !== endMs) seg.ended_at = new Date(clipEnd).toISOString();
    seg.duration_minutes = Math.max(0, Math.round((clipEnd - clipStart) / 60000));
    segments.push(seg);
  }

  // Build summary: total minutes per app per device
  const summaryNested = new Map<string, Map<string, number>>();
  for (const s of segments) {
    let appMap = summaryNested.get(s.device_id);
    if (!appMap) {
      appMap = new Map();
      summaryNested.set(s.device_id, appMap);
    }
    appMap.set(s.app_name, (appMap.get(s.app_name) || 0) + s.duration_minutes);
  }

  const summary: Record<string, Record<string, number>> = {};
  for (const [devId, appMap] of summaryNested) {
    summary[devId] = Object.fromEntries(appMap);
  }

  return Response.json({ date, segments, summary });
}

interface Span {
  seg: TimelineSegment;
  startMs: number;
  endMs: number;
  platform: string;
}

/**
 * iOS 时间线宽容度：短于 minMs 的已结束段不单独显示；若它（或一串连续的短段）
 * 两侧是同一个 App 且首尾相接，两侧合并成一段。
 *   微信 5分 → B站 3秒 → 微信 2分   ⇒   微信 7分
 * 进行中的段（ended_at = null）即使很短也保留：那是"现在正在用"。
 * 其他平台有心跳，原样返回。
 */
function absorbShortIosSpans(spans: Span[], minMs: number): Span[] {
  const result: Span[] = [];
  // 每台 iOS 设备：最后一个保留段，以及从它末尾开始、被短段连续覆盖到的位置
  const lastKept = new Map<string, Span>();
  const chainEnd = new Map<string, number | null>();

  for (const span of spans) {
    if (span.platform !== "ios") {
      result.push(span);
      continue;
    }
    const device = span.seg.device_id;
    const chain = chainEnd.get(device) ?? null;
    const isShort = span.seg.ended_at !== null && span.endMs - span.startMs < minMs;

    if (isShort) {
      chainEnd.set(device, chain !== null && span.startMs === chain ? span.endMs : null);
      continue;
    }

    const prev = lastKept.get(device);
    if (prev && prev.seg.app_id === span.seg.app_id && chain !== null && span.startMs === chain) {
      prev.endMs = span.endMs;
      prev.seg.ended_at = span.seg.ended_at;
      chainEnd.set(device, span.endMs);
      continue;
    }

    result.push(span);
    lastKept.set(device, span);
    chainEnd.set(device, span.endMs);
  }
  return result;
}
