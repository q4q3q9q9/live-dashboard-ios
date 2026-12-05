// 会话归属：一条"关闭"（离线标记）到底结束了哪一次"打开"。
//
// 上报接口（决定接受 / 忽略关闭、是否改设备状态）和时间线（决定每段在哪里结束）
// 必须用同一套规则，否则两边对同一串事件的理解不一致：例如时间线认为某条标记
// 是错位的、丢掉了它，上报接口却仍被它挡住，导致下一次正常关闭被忽略。
//
// 规则（事件按 db.ts EVENT_ORDER_ASC 排序后逐条处理，与到达顺序无关）：
//   - "打开"：成为该设备最近的打开，尚未被关闭。
//   - "关闭 K"（K 为应用的 match_key）：
//       1. 最近的打开是 K 且尚未关闭 → 关闭它；
//       2. 否则，最近的打开是别的 App X、X 打开不超过 IOS_SWITCH_JITTER_MS，且 X 之前
//          那次打开是 K 且尚未关闭 → 关闭那次。这是切换 App 时"关 A"的时间戳比"开 B"
//          晚一两秒：A 的关闭仍然有效，A 结算到 B 打开的时刻；
//       3. 都不满足 → 孤立标记，不结束任何会话。
//   - "关闭 *"（无条件离线：锁屏 / 睡眠专注模式）：关闭最近的打开（若尚未关闭）。
//     iOS 会话打开已超过 IOS_IDLE_MINUTES 时不关闭——那次会话已按超时结束，不能被
//     一条很晚的 * 延长到 * 的时刻（设备已离线时收到的 * 同样只作为截止依据）。
//   - 同一时刻：默认关闭先于打开（切换 App：关 A、开 B 同一秒）；但关闭 K 与同一时刻的
//     打开 K 是同一应用时，排到那次打开之后、由它结束（点开随即划掉，打开与关闭同一秒）。
//   - 缺少 match_key 的旧记录（升级前写入）：用它存下的 app_id 算出同样的应用身份再核对；
//     只有 app_id 已被匿名成 private（原始 ID 已抹掉）时才无法核对，按旧行为视为匹配。

import type { ActivityRecord } from "../types";
import {
  getEventsAt,
  getEventsFrom,
  getEventsInRange,
  getFirstOpenFrom,
  getNthOpenBefore,
  hmacTitle,
} from "../db";
import { SECRET_APP_ID } from "./app-mapper";
import { IOS_IDLE_MS, IOS_SWITCH_JITTER_MS, UNCONDITIONAL_CLOSE_KEY, isOfflineMarker } from "./ios";

export interface OpenSession {
  event: ActivityRecord;
  /** 被显式关闭的时间（毫秒）；null 表示没有收到属于它的关闭 */
  closedAtMs: number | null;
}

/**
 * 打开记录的应用身份。新记录直接存了 match_key；旧记录用 app_id 按写入时同样的
 * 方式算（report.ts：hmacTitle("app:" + 原始 app_id 小写)）。返回 null 表示无法确定。
 */
function openKey(open: ActivityRecord): string | null {
  if (open.match_key) return open.match_key;
  if (!open.app_id || open.app_id === SECRET_APP_ID) return null;
  return hmacTitle(`app:${open.app_id.toLowerCase()}`);
}

function keyMatches(open: ActivityRecord, key: string): boolean {
  if (key === UNCONDITIONAL_CLOSE_KEY) return true;
  const own = openKey(open);
  if (!key || own === null) return true;
  return own === key;
}

const toMs = (iso: string) => new Date(iso).getTime();

export class SessionTracker {
  // 每台设备只需记住最近两次打开（规则 2 最多回看一次）
  private recent = new Map<string, OpenSession[]>();

  /** 记录一次打开，返回它的会话对象（之后被关闭时 closedAtMs 会被填上） */
  open(event: ActivityRecord): OpenSession {
    const session: OpenSession = { event, closedAtMs: null };
    const list = this.recent.get(event.device_id) ?? [];
    list.push(session);
    if (list.length > 2) list.shift();
    this.recent.set(event.device_id, list);
    return session;
  }

  /** 尝试关闭：返回被关闭的会话；孤立标记返回 null（不改变任何状态） */
  close(deviceId: string, key: string, atMs: number): OpenSession | null {
    const target = this.findTarget(deviceId, key, atMs);
    if (target) target.closedAtMs = atMs;
    return target;
  }

  /** 同 close，但只查询不修改 */
  findTarget(deviceId: string, key: string, atMs: number): OpenSession | null {
    const list = this.recent.get(deviceId);
    const last = list?.[list.length - 1];
    if (!last) return null;
    if (last.closedAtMs === null && keyMatches(last.event, key)) {
      const timedOut =
        key === UNCONDITIONAL_CLOSE_KEY &&
        last.event.platform === "ios" &&
        atMs - toMs(last.event.started_at) > IOS_IDLE_MS;
      return timedOut ? null : last;
    }
    if (key === UNCONDITIONAL_CLOSE_KEY || !key) return null;

    const prev = list!.length > 1 ? list![0]! : null;
    if (
      prev &&
      prev.closedAtMs === null &&
      openKey(last.event) !== null &&
      !keyMatches(last.event, key) &&
      keyMatches(prev.event, key) &&
      atMs - toMs(last.event.started_at) <= IOS_SWITCH_JITTER_MS
    ) {
      return prev;
    }
    return null;
  }

  /** 每条关闭标记结束了哪次会话（孤立标记不在其中）；由 feed 填写 */
  readonly closedBy = new Map<ActivityRecord, OpenSession>();

  /** 按顺序喂入一串事件（打开 / 关闭标记混合）。返回每条打开对应的会话对象 */
  feed(events: ActivityRecord[]): Map<ActivityRecord, OpenSession> {
    const sessions = new Map<ActivityRecord, OpenSession>();
    for (const e of reorderSameInstant(events)) {
      if (isOfflineMarker(e.app_id)) {
        const target = this.close(e.device_id, e.match_key ?? "", toMs(e.started_at));
        if (target) this.closedBy.set(e, target);
      } else {
        sessions.set(e, this.open(e));
      }
    }
    return sessions;
  }
}

/**
 * 同一设备、同一时刻的事件：默认"关闭先于打开"（切换 App：关 A、开 B 同一秒）。
 * 例外：关闭 K 与同一时刻的打开 K 同属一个应用时，它关的就是这次打开——
 * 快捷指令时间戳只到秒，点开 App 随即划掉，打开与关闭落在同一秒；按默认顺序
 * 这条关闭会落在打开之前，变成孤立标记，设备挂在线直到超时。
 * 这类关闭挪到同一时刻的打开之后。* 与缺少应用身份的关闭不参与（保持先关后开）。
 * 输入须已按 EVENT_ORDER_ASC 排好序。
 */
function reorderSameInstant(events: ActivityRecord[]): ActivityRecord[] {
  const out: ActivityRecord[] = [];
  let i = 0;
  while (i < events.length) {
    const first = events[i]!;
    let j = i + 1;
    // 只按时刻分组：时间线里多台设备的同刻事件可能交错，规则按设备分别判断
    while (j < events.length && events[j]!.started_at === first.started_at) j++;
    const group = events.slice(i, j);
    i = j;
    if (group.length < 2) {
      out.push(...group);
      continue;
    }
    const openKeys = new Set<string>(); // device_id + "\n" + 应用身份
    for (const e of group) {
      if (isOfflineMarker(e.app_id)) continue;
      const k = openKey(e);
      if (k) openKeys.add(`${e.device_id}\n${k}`);
    }
    const ownsOpen = (e: ActivityRecord) =>
      isOfflineMarker(e.app_id) &&
      !!e.match_key &&
      e.match_key !== UNCONDITIONAL_CLOSE_KEY &&
      openKeys.has(`${e.device_id}\n${e.match_key}`);
    out.push(
      ...group.filter((e) => isOfflineMarker(e.app_id) && !ownsOpen(e)),
      ...group.filter((e) => !isOfflineMarker(e.app_id)),
      ...group.filter(ownsOpen)
    );
  }
  return out;
}

// ── 重放窗口：按会话边界读取，不按条数 ──
//
// 规则最多涉及最近两次打开（规则 2 回看一次），再多留一次作余量：往前读到倒数
// 第 3 次打开为止，其间的关闭标记全部读入——无论夹了多少条对应不上的标记，
// 这几次打开是否已被关闭都能确定。

/** 某设备严格早于 ts 的、足以确定会话状态的全部事件（按事件顺序） */
export function loadReplayBefore(deviceId: string, ts: string): ActivityRecord[] {
  const third = getNthOpenBefore.get(deviceId, ts, 2) as { started_at: string } | null;
  return getEventsInRange.all(deviceId, third?.started_at ?? "", ts) as ActivityRecord[];
}

/** 某设备恰好在 ts 时刻的全部事件（按事件顺序） */
export function loadEventsAt(deviceId: string, ts: string): ActivityRecord[] {
  return getEventsAt.all(deviceId, ts) as ActivityRecord[];
}

/**
 * 某设备 ts 及之后、足以确定 ts 时（或之前）那次会话如何结束的全部事件：直到下一次打开
 * （skipOpenId：正在处理的、就在 ts 的那条打开本身不算"下一次"）
 * 再加切换容差（规则 2 的错位关闭可能晚于下一次打开）。之后再无打开时读到底——
 * 只剩关闭标记，数量受时间范围限制。
 */
export function loadReplayAfter(deviceId: string, ts: string, skipOpenId = -1): ActivityRecord[] {
  const next = getFirstOpenFrom.get(deviceId, ts, skipOpenId) as { started_at: string } | null;
  if (!next) return getEventsFrom.all(deviceId, ts) as ActivityRecord[];
  const until = new Date(toMs(next.started_at) + IOS_SWITCH_JITTER_MS + 1).toISOString();
  return getEventsInRange.all(deviceId, ts, until) as ActivityRecord[];
}
