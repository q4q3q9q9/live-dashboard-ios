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
//   - 缺少 match_key 的旧数据：按旧行为，视为与最近的打开匹配。

import type { ActivityRecord } from "../types";
import { IOS_IDLE_MS, IOS_SWITCH_JITTER_MS, UNCONDITIONAL_CLOSE_KEY, isOfflineMarker } from "./ios";

export interface OpenSession {
  event: ActivityRecord;
  /** 被显式关闭的时间（毫秒）；null 表示没有收到属于它的关闭 */
  closedAtMs: number | null;
}

function keyMatches(open: ActivityRecord, key: string): boolean {
  if (key === UNCONDITIONAL_CLOSE_KEY) return true;
  if (!key || !open.match_key) return true;
  return open.match_key === key;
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
      last.event.match_key &&
      !keyMatches(last.event, key) &&
      keyMatches(prev.event, key) &&
      atMs - toMs(last.event.started_at) <= IOS_SWITCH_JITTER_MS
    ) {
      return prev;
    }
    return null;
  }

  /** 按顺序喂入一串事件（打开 / 关闭标记混合）。返回每条打开对应的会话对象 */
  feed(events: ActivityRecord[]): Map<ActivityRecord, OpenSession> {
    const sessions = new Map<ActivityRecord, OpenSession>();
    for (const e of events) {
      if (isOfflineMarker(e.app_id)) {
        this.close(e.device_id, e.match_key ?? "", toMs(e.started_at));
      } else {
        sessions.set(e, this.open(e));
      }
    }
    return sessions;
  }
}
