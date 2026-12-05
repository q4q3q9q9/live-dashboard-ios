import { Database } from "bun:sqlite";

const DB_PATH = process.env.DB_PATH || "./live-dashboard.db";

export const db = new Database(DB_PATH, { create: true });

// Performance pragmas
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 5000");
db.run("PRAGMA synchronous = NORMAL");

// Activities table
db.run(`
  CREATE TABLE IF NOT EXISTS activities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    app_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    window_title TEXT DEFAULT '',
    title_hash TEXT NOT NULL DEFAULT '',
    time_bucket INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  )
`);

// Dedup unique constraint
db.run(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_dedup
  ON activities(device_id, app_id, title_hash, time_bucket)
`);

// Query indexes
db.run(`
  CREATE INDEX IF NOT EXISTS idx_activities_device_started
  ON activities(device_id, started_at DESC)
`);
db.run(`
  CREATE INDEX IF NOT EXISTS idx_activities_started
  ON activities(started_at DESC)
`);
db.run(`
  CREATE INDEX IF NOT EXISTS idx_activities_created
  ON activities(created_at)
`);

// Device states table
db.run(`
  CREATE TABLE IF NOT EXISTS device_states (
    device_id TEXT PRIMARY KEY,
    device_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    app_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    window_title TEXT DEFAULT '',
    last_seen_at TEXT NOT NULL,
    is_online INTEGER DEFAULT 1
  )
`);

// ── Schema migration: add display_title + extra columns ──

const KNOWN_TABLES = new Set(["activities", "device_states"]);

function columnExists(table: string, column: string): boolean {
  if (!KNOWN_TABLES.has(table)) {
    throw new Error(`columnExists: unknown table "${table}"`);
  }
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((r) => r.name === column);
}

// activities.display_title
if (!columnExists("activities", "display_title")) {
  db.run("ALTER TABLE activities ADD COLUMN display_title TEXT DEFAULT ''");
}

// device_states.display_title
if (!columnExists("device_states", "display_title")) {
  db.run("ALTER TABLE device_states ADD COLUMN display_title TEXT DEFAULT ''");
}

// device_states.extra (JSON string for battery, etc.)
if (!columnExists("device_states", "extra")) {
  db.run("ALTER TABLE device_states ADD COLUMN extra TEXT DEFAULT '{}'");
}

// device_states.match_key — 仅服务端使用的应用身份（原始 app_id 的 HMAC）。
// 私密应用对外统一匿名成 "private"，关闭事件匹配不能靠 app_id，只能靠它。
// 不出现在任何对外接口里（current.ts 会剥掉）。
if (!columnExists("device_states", "match_key")) {
  db.run("ALTER TABLE device_states ADD COLUMN match_key TEXT DEFAULT ''");
}

// device_states.opened_at — 当前会话"打开"事件的事件时间（客户端 timestamp 优先）。
// 用来丢弃乱序到达的旧事件：早于它的关闭 / 打开都属于上一个会话。
if (!columnExists("device_states", "opened_at")) {
  db.run("ALTER TABLE device_states ADD COLUMN opened_at TEXT DEFAULT ''");
}

// device_states.offline_after — 计划离线时间（iOS 关闭 App 后的宽限期，见 services/ios.ts）。
// 到点前仍显示在线；期间有新的打开会清空它。不出现在对外接口里。
if (!columnExists("device_states", "offline_after")) {
  db.run("ALTER TABLE device_states ADD COLUMN offline_after TEXT DEFAULT ''");
}

// device_states.closed_at — 已停用（保留列以兼容已有数据库）。"打开"是否已被更晚的
// 关闭结束，现在由 report.ts 按事件重放判断（services/sessions.ts），不再看这一列。
if (!columnExists("device_states", "closed_at")) {
  db.run("ALTER TABLE device_states ADD COLUMN closed_at TEXT DEFAULT ''");
}

// activities.match_key — 仅服务端使用的应用身份（同 device_states.match_key）。
// 迟到的关闭事件要找回"它关的是哪一次打开"，私密应用对外都是 private，只能靠它。
if (!columnExists("activities", "match_key")) {
  db.run("ALTER TABLE activities ADD COLUMN match_key TEXT DEFAULT ''");
}

// device_states.closed_all_at — 分支上的过渡版本用过的列（无条件离线时间），已停用。
// 那个版本在设备已离线时只写这一列、不写离线标记；现在改为按活动记录重放判断，
// 所以把它迁移成一条 * 离线标记（已有同刻标记则跳过），再清空。
// 列本身保留（SQLite 删列代价大），对外接口里显式剔除。
if (columnExists("device_states", "closed_all_at")) {
  db.run(`
    INSERT INTO activities (device_id, device_name, platform, app_id, app_name, window_title,
      display_title, title_hash, time_bucket, started_at, match_key)
    SELECT s.device_id, s.device_name, s.platform, '__offline__', '', '', '',
      'offline:migrated:' || s.device_id || ':' || s.closed_all_at, 0, s.closed_all_at, '*'
    FROM device_states s
    WHERE s.closed_all_at IS NOT NULL AND s.closed_all_at != ''
      AND NOT EXISTS (
        SELECT 1 FROM activities a
        WHERE a.device_id = s.device_id AND a.started_at = s.closed_all_at
          AND a.app_id = '__offline__' AND a.match_key = '*'
      )
  `);
  db.run("UPDATE device_states SET closed_all_at = '' WHERE closed_all_at != ''");
}

// 回填 opened_at：更早的版本没有这一列，升级后为空，关闭事件就无法确认"关的是不是
// 设备当前会话"，设备会一直显示在线。只回填能确认的情况：该设备最近一次打开
// 就是状态里的这个应用（按 app_id 核对），取那次打开的时间。已有值的行不动。
db.run(`
  UPDATE device_states SET opened_at = (
    SELECT a.started_at FROM activities a
    WHERE a.device_id = device_states.device_id AND a.app_id != '__offline__'
    ORDER BY a.started_at DESC, a.id DESC LIMIT 1
  )
  WHERE (opened_at IS NULL OR opened_at = '')
    AND (
      SELECT a.app_id FROM activities a
      WHERE a.device_id = device_states.device_id AND a.app_id != '__offline__'
      ORDER BY a.started_at DESC, a.id DESC LIMIT 1
    ) = device_states.app_id
`);

// ── Health records table ──

db.run(`
  CREATE TABLE IF NOT EXISTS health_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    type TEXT NOT NULL,
    value REAL NOT NULL,
    unit TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    end_time TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(device_id, type, recorded_at, end_time)
  )
`);

db.run(`
  CREATE INDEX IF NOT EXISTS idx_health_records_recorded
  ON health_records(recorded_at)
`);

db.run(`
  CREATE INDEX IF NOT EXISTS idx_health_records_type
  ON health_records(type, recorded_at)
`);
db.run(`
  CREATE INDEX IF NOT EXISTS idx_health_records_device_recorded
  ON health_records(device_id, recorded_at)
`);

// ── Device consent table (privacy/compliance) ──
// consent 的概念与 device_consents 表结构参考了 @nmb1337 在 PR #37 中的
// 设计，特此致谢。此处以 REQUIRE_EXPLICIT_CONSENT 环境变量开关的最小实现
// 落地，默认关闭以保持对现有 agent 的向后兼容。

db.run(`
  CREATE TABLE IF NOT EXISTS device_consents (
    device_id TEXT PRIMARY KEY,
    consent_version INTEGER NOT NULL DEFAULT 1,
    activity_reporting INTEGER NOT NULL DEFAULT 0,
    health_reporting INTEGER NOT NULL DEFAULT 0,
    granted_scopes TEXT NOT NULL DEFAULT '[]',
    granted_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`);

// ── HMAC hash secret validation ──

const HASH_SECRET = process.env.HASH_SECRET || "";
if (!HASH_SECRET) {
  console.error("[db] FATAL: HASH_SECRET not set. This is required for privacy-safe title hashing.");
  console.error("[db] Generate one with: openssl rand -hex 32");
  process.exit(1);
}

export function hmacTitle(title: string): string {
  const hmac = new Bun.CryptoHasher("sha256", HASH_SECRET);
  hmac.update(title);
  return hmac.digest("hex");
}

// Prepared statements
// match_key 同样写入：关闭事件在重放时要核对"关的是不是这个应用"，
// 缺少它的记录只能按旧行为宽松匹配（见 services/sessions.ts）。
export const insertActivity = db.prepare(`
  INSERT INTO activities (device_id, device_name, platform, app_id, app_name, window_title, display_title, title_hash, time_bucket, started_at, match_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(device_id, app_id, title_hash, time_bucket) DO NOTHING
`);

// 被 insertActivity 去重时，窗口里已有的那条记录（与唯一索引同一组列）
export const getDedupedActivity = db.prepare(`
  SELECT started_at FROM activities
  WHERE device_id = ? AND app_id = ? AND title_hash = ? AND time_bucket = ?
`);

// iOS 事件（打开 / 关闭标记）写入：带 match_key。每条都是会话边界，title_hash 由调用方给唯一值
export const insertIosEvent = db.prepare(`
  INSERT INTO activities (device_id, device_name, platform, app_id, app_name, window_title, display_title, title_hash, time_bucket, started_at, match_key)
  VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
`);

// 事件的确定顺序（所有读取处一致）：started_at → 同一时刻"关闭"先于"打开" → 写入顺序。
// 同一秒内"关 A、开 B"是切换 App 的正常情况，顺序不定会让 B 整段丢失。
export const EVENT_ORDER_ASC = "started_at ASC, (app_id = '__offline__') DESC, id ASC";
export const EVENT_ORDER_DESC = "started_at DESC, (app_id = '__offline__') ASC, id DESC";

// ── 会话重放用的查询（按会话边界取，不按条数：中间夹多少条无关记录都不影响）──
// 用法见 services/sessions.ts 的 loadReplayBefore / loadReplayAfter。

/** 某设备严格早于 ts 的第 (offset+1) 近的"打开"的时间（离线标记不算） */
export const getNthOpenBefore = db.prepare(`
  SELECT started_at FROM activities
  WHERE device_id = ? AND started_at < ? AND app_id != '__offline__'
  ORDER BY ${EVENT_ORDER_DESC} LIMIT 1 OFFSET ?
`);

/**
 * 某设备 ts 及之后的第一次"打开"的时间；与 ts 同一时刻的只算 id 大于 afterId 的
 * （跳过正在处理的那条打开本身；不需要跳过时传 -1）
 */
export const getFirstOpenFrom = db.prepare(`
  SELECT started_at FROM activities
  WHERE device_id = ?1 AND app_id != '__offline__'
    AND (started_at > ?2 OR (started_at = ?2 AND id > ?3))
  ORDER BY ${EVENT_ORDER_ASC} LIMIT 1
`);

/** 某设备 [from, to) 内的全部事件（按事件顺序） */
export const getEventsInRange = db.prepare(`
  SELECT * FROM activities WHERE device_id = ? AND started_at >= ? AND started_at < ?
  ORDER BY ${EVENT_ORDER_ASC}
`);

/** 某设备恰好在 ts 时刻的全部事件（按事件顺序） */
export const getEventsAt = db.prepare(`
  SELECT * FROM activities WHERE device_id = ? AND started_at = ?
  ORDER BY ${EVENT_ORDER_ASC}
`);

/** 某设备 from 及之后的全部事件（按事件顺序） */
export const getEventsFrom = db.prepare(`
  SELECT * FROM activities WHERE device_id = ? AND started_at >= ?
  ORDER BY ${EVENT_ORDER_ASC}
`);

/** 同一时刻、同一应用、同类（打开 / 关闭）的事件是否已存在——用于重试幂等 */
export const findSameEvent = db.prepare(`
  SELECT id FROM activities
  WHERE device_id = ? AND started_at = ? AND match_key = ? AND (app_id = '__offline__') = ?
  LIMIT 1
`);

export const upsertDeviceState = db.prepare(`
  INSERT INTO device_states (device_id, device_name, platform, app_id, app_name, window_title, display_title, last_seen_at, extra, match_key, opened_at, is_online)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT(device_id) DO UPDATE SET
    device_name = excluded.device_name,
    platform = excluded.platform,
    app_id = excluded.app_id,
    app_name = excluded.app_name,
    window_title = excluded.window_title,
    display_title = excluded.display_title,
    last_seen_at = excluded.last_seen_at,
    extra = excluded.extra,
    match_key = excluded.match_key,
    opened_at = excluded.opened_at,
    offline_after = '',
    is_online = 1
`);

export const getAllDeviceStates = db.prepare(`
  SELECT * FROM device_states ORDER BY last_seen_at DESC
`);

export const getRecentActivities = db.prepare(`
  SELECT * FROM activities WHERE app_id != '__offline__' ORDER BY started_at DESC LIMIT 20
`);

export const getTimelineByRange = db.prepare(`
  SELECT * FROM activities
  WHERE started_at >= ? AND started_at < ?
  ORDER BY ${EVENT_ORDER_ASC}
`);

export const getTimelineByRangeAndDevice = db.prepare(`
  SELECT * FROM activities
  WHERE device_id = ? AND started_at >= ? AND started_at < ?
  ORDER BY ${EVENT_ORDER_ASC}
`);

// 参数：iOS 超时分钟数。iOS 只有事件触发上报、没有心跳，不能用 1 分钟超时。
// 已有计划离线时间（关闭后的宽限期）的设备只按它到期：会话已经结束、离线时刻已定，
// 空闲超时恰好落在宽限期内时不能提前判离线，否则宽限期内切到别的 App 仍会闪离线。
export const markOfflineDevices = db.prepare(`
  UPDATE device_states SET is_online = 0
  WHERE is_online = 1
  AND CASE
    WHEN offline_after IS NOT NULL AND offline_after != ''
      THEN offline_after <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    ELSE (last_seen_at IS NULL OR last_seen_at = '' OR datetime(last_seen_at) IS NULL
          OR datetime(last_seen_at) < datetime(
               'now',
               CASE WHEN platform = 'ios' THEN '-' || ? || ' minutes' ELSE '-1 minute' END
             ))
  END
`);

export const getDeviceState = db.prepare(`
  SELECT * FROM device_states WHERE device_id = ?
`);

// 显式离线：保留当前应用信息，只翻转在线状态并刷新 last_seen_at
export const setDeviceOffline = db.prepare(`
  UPDATE device_states SET is_online = 0, offline_after = '', last_seen_at = ? WHERE device_id = ?
`);

// 计划离线：到 offline_after 时刻才算离线（读接口与定时任务都会按它判断）
export const scheduleDeviceOffline = db.prepare(`
  UPDATE device_states SET offline_after = ? WHERE device_id = ?
`);

export const cleanupOldActivities = db.prepare(`
  DELETE FROM activities WHERE created_at < datetime('now', '-7 days')
`);

export const upsertDeviceConsent = db.prepare(`
  INSERT INTO device_consents (
    device_id,
    consent_version,
    activity_reporting,
    health_reporting,
    granted_scopes,
    granted_at,
    updated_at
  )
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(device_id) DO UPDATE SET
    consent_version = excluded.consent_version,
    activity_reporting = excluded.activity_reporting,
    health_reporting = excluded.health_reporting,
    granted_scopes = excluded.granted_scopes,
    granted_at = excluded.granted_at,
    updated_at = excluded.updated_at
`);

const getDeviceConsentById = db.prepare(`
  SELECT
    device_id,
    consent_version,
    activity_reporting,
    health_reporting,
    granted_scopes,
    granted_at,
    updated_at
  FROM device_consents
  WHERE device_id = ?
  LIMIT 1
`);

type DeviceConsentRow = {
  device_id: string;
  consent_version: number;
  activity_reporting: number;
  health_reporting: number;
  granted_scopes: string;
  granted_at: string;
  updated_at: string;
};

const REQUIRE_EXPLICIT_CONSENT = /^(1|true|yes)$/i.test(
  process.env.REQUIRE_EXPLICIT_CONSENT || ""
);

export function isExplicitConsentRequired(): boolean {
  return REQUIRE_EXPLICIT_CONSENT;
}

export function getDeviceConsent(deviceId: string): DeviceConsentRow | null {
  return (getDeviceConsentById.get(deviceId) as DeviceConsentRow | undefined) || null;
}

export function canReportActivity(deviceId: string): boolean {
  if (!REQUIRE_EXPLICIT_CONSENT) return true;
  const consent = getDeviceConsent(deviceId);
  return !!consent && consent.activity_reporting === 1;
}

export function canReportHealth(deviceId: string): boolean {
  if (!REQUIRE_EXPLICIT_CONSENT) return true;
  const consent = getDeviceConsent(deviceId);
  return !!consent && consent.health_reporting === 1;
}

export function cleanupUnconfiguredDeviceData(allowedDeviceIds: string[]): {
  deviceStatesDeleted: number;
  activitiesDeleted: number;
  healthRecordsDeleted: number;
} {
  if (allowedDeviceIds.length === 0) {
    return {
      deviceStatesDeleted: 0,
      activitiesDeleted: 0,
      healthRecordsDeleted: 0,
    };
  }

  const placeholders = allowedDeviceIds.map(() => "?").join(", ");

  const deleteDeviceStates = db.prepare(
    `DELETE FROM device_states WHERE device_id NOT IN (${placeholders})`
  );
  const deleteActivities = db.prepare(
    `DELETE FROM activities WHERE device_id NOT IN (${placeholders})`
  );
  const deleteHealthRecords = db.prepare(
    `DELETE FROM health_records WHERE device_id NOT IN (${placeholders})`
  );

  const tx = db.transaction((ids: string[]) => {
    const deviceStatesDeleted = deleteDeviceStates.run(...ids).changes;
    const activitiesDeleted = deleteActivities.run(...ids).changes;
    const healthRecordsDeleted = deleteHealthRecords.run(...ids).changes;
    return { deviceStatesDeleted, activitiesDeleted, healthRecordsDeleted };
  });

  return tx(allowedDeviceIds);
}

export default db;
