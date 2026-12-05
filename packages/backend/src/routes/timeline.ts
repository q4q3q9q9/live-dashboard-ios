import {
  getActivitiesFrom,
  getEventsBefore,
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
import { SessionTracker } from "../services/sessions";

// 跨日补读的事件条数。前一天：要能确定日界线时的会话归属——规则最多涉及最近
// 两次打开和其间的关闭标记，切换 App 时错位的标记也可能排在最后。后一天：要能
// 找到当天最后一段的结束（下一次打开或它的关闭）。
const CROSS_DAY_BEFORE = 10;
const CROSS_DAY_AFTER = 5;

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
  // 日界线两侧各几条相邻事件，先按完整会话算段，最后再按当天范围裁剪。
  // （iOS 一段可长达 IOS_IDLE_MINUTES，23:55 打开、00:05 关闭应两天各记 5 分钟；
  // 有心跳的平台跨日段本就很短，裁剪后同样更准确。）
  // 只补读一条不够：23:59:58 开 B、23:59:59 是 A 的错位关闭标记时，前一天的
  // 最后一条是那条标记，看不到 B 的打开，次日时间线会漏掉仍在使用的 B。
  const deviceIds = deviceId ? [deviceId] : getConfiguredDeviceIds();
  for (const id of deviceIds) {
    activities.push(...(getEventsBefore.all(id, dayRange.start, CROSS_DAY_BEFORE) as ActivityRecord[]));
    activities.push(...(getActivitiesFrom.all(id, dayRange.end, CROSS_DAY_AFTER) as ActivityRecord[]));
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

  // 每次打开是否被显式关闭、在何时关闭：与上报接口同一套规则（services/sessions.ts）。
  // 关闭标记本身不成段；不属于任何打开的孤立标记直接忽略。
  const sessions = new SessionTracker().feed(activities);
  const opens = activities.filter((a) => !isOfflineMarker(a.app_id));

  // Build timeline segments with duration
  // Gap threshold: if time between two consecutive activities exceeds this,
  // the device was likely offline (sleep/shutdown). Agent heartbeats every 60s,
  // so a 2-minute gap means the device went away.
  // iOS 没有心跳（只在 App 打开/关闭时上报）：
  //   - 收到属于这次打开的关闭：结束于关闭时刻与下一次打开中较早者，按真实时长计入，
  //     上限 IOS_MAX_SESSION_MINUTES（超出按 IDLE 结算）。切换 App 时关闭晚于下一次
  //     打开一两秒，正好结束于下一次打开；
  //   - 否则（切到别的 App、或之后再无事件）：间隔在 IOS_IDLE_MINUTES 内整段计入，
  //     超出按 IDLE 封顶，与离线判定保持一致。
  const GAP_THRESHOLD_MS = 2 * 60 * 1000;
  const gapPolicy = (platform: string) =>
    platform === "ios"
      ? { threshold: IOS_IDLE_MS, cap: IOS_IDLE_MS }
      : { threshold: GAP_THRESHOLD_MS, cap: 60_000 };

  // Find the next open for every device in one reverse pass. The former
  // nested forward search was O(n²) for interleaved device timelines.
  const nextStartedAt = new Array<string | null>(opens.length).fill(null);
  const nextByDevice = new Map<string, ActivityRecord>();
  for (let i = opens.length - 1; i >= 0; i--) {
    const activity = opens[i];
    if (!activity) continue;
    nextStartedAt[i] = nextByDevice.get(activity.device_id)?.started_at ?? null;
    nextByDevice.set(activity.device_id, activity);
  }

  // 先按完整会话算出每段的 [startMs, endMs]，裁剪放到最后
  const nowMs = Date.now();
  const spans: Span[] = [];
  // iOS：每个设备最后一个输出段，用于合并相邻同应用段（重复的"打开"事件）
  const lastIosSpan = new Map<string, Span>();
  for (let i = 0; i < opens.length; i++) {
    const a = opens[i];
    if (!a) continue;
    // 私密应用对外统一为 private（历史数据可能仍是原始 ID）；合并也按对外 ID 进行
    const pub = toPublicApp(a.app_id, a.platform, a.app_name, a.display_title);
    let endedAt = nextStartedAt[i] ?? null;

    const startMs = new Date(a.started_at).getTime();
    if (isNaN(startMs)) continue; // skip malformed timestamps

    let endMs = endedAt ? new Date(endedAt).getTime() : startMs;
    if (isNaN(endMs)) endMs = startMs;

    // 显式关闭：结束于关闭与下一次打开中较早者
    const closedAtMs = sessions.get(a)?.closedAtMs ?? null;
    if (closedAtMs !== null && (!endedAt || closedAtMs < endMs)) {
      endMs = closedAtMs;
      endedAt = new Date(endMs).toISOString();
    }

    if (closedAtMs !== null && a.platform === "ios") {
      // iOS 没有心跳，关闭事件是唯一的会话终点证据：按真实时长计入（有上限）
      if (endMs - startMs > IOS_MAX_SESSION_MS) {
        endMs = startMs + IOS_IDLE_MS;
        endedAt = new Date(endMs).toISOString();
      }
    } else {
      // 其他平台有心跳：即使收到显式关闭，间隔超过阈值也说明中途已离开，
      // 仍按心跳规则封顶（09:00 上报后再无心跳、09:45 才关闭，只记 1 分钟）。
      // If the gap to the next activity exceeds the threshold, the device was
      // offline in between. Cap this segment's end to 1 minute after its start
      // (approximate last heartbeat window) instead of spanning the full gap.
      const gap = gapPolicy(a.platform);
      if (endedAt && endMs - startMs > gap.threshold) {
        endMs = startMs + gap.cap;
        endedAt = new Date(endMs).toISOString();
      }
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
