export interface DeviceInfo {
  device_id: string;
  device_name: string;
  platform: "windows" | "android" | "macos" | "linux" | "ios";
}

export interface ReportPayload {
  app_id: string;
  window_title?: string;
  timestamp?: string;
  /** 显式离线：仅当设备当前应用就是 app_id 时生效（iOS「App 已关闭」自动化用） */
  offline?: boolean;
  extra?: {
    battery_percent?: number;
    battery_charging?: boolean;
    music?: {
      title?: string;
      artist?: string;
      app?: string;
    };
  };
}

export interface ActivityRecord {
  id: number;
  device_id: string;
  device_name: string;
  platform: string;
  app_id: string;
  app_name: string;
  status_text?: string;
  window_title: string;
  display_title: string;
  started_at: string;
  created_at: string;
  match_key?: string; // server-only, never exposed
}

export interface DeviceState {
  device_id: string;
  device_name: string;
  platform: string;
  app_id: string;
  app_name: string;
  status_text?: string;
  window_title: string;
  display_title: string;
  last_seen_at: string;
  is_online: number;
  extra: string; // JSON string
  match_key?: string; // server-only, never exposed
  opened_at?: string; // server-only, never exposed
  offline_after?: string; // server-only, never exposed (scheduled offline time)
  closed_at?: string; // server-only, never exposed (deprecated, unused)
  closed_all_at?: string; // server-only, never exposed (deprecated, migrated to markers)
}

export interface TimelineSegment {
  app_name: string;
  app_id: string;
  status_text: string;
  display_title: string;
  started_at: string;
  ended_at: string | null;
  duration_minutes: number;
  device_id: string;
  device_name: string;
}

export interface HealthRecord {
  device_id: string;
  type: string;
  value: number;
  unit: string;
  recorded_at: string;
  end_time: string;
}
