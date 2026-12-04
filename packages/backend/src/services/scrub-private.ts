// 启动时清理库里残留的私密应用原始标识。
//
// 写库时会把私密应用匿名成 private，但以下数据可能仍是原始包名 / bundle id：
//   - 升级前落库的历史记录；
//   - 之后才被加入私密规则（名称表 / 标识关键词）的应用。
// 对外接口在输出时也会再匿名一次（toPublicApp），这里负责让数据本身也不留原始 ID。
import { db } from "../db";
import { resolveAppMeta, SECRET_APP_ID } from "./app-mapper";
import { SECRET_APP_NAME } from "./privacy-tiers";
import { OFFLINE_MARKER_APP_ID } from "./ios";

interface AppKey {
  platform: string;
  app_id: string;
  app_name: string;
}

export function scrubPrivateAppIds(): { activities: number; deviceStates: number } {
  const result = { activities: 0, deviceStates: 0 };
  const tables = [
    { table: "activities", key: "activities" as const },
    { table: "device_states", key: "deviceStates" as const },
  ];
  for (const { table, key } of tables) {
    const rows = db
      .query(
        `SELECT DISTINCT platform, app_id, app_name FROM ${table}
         WHERE app_id NOT IN (?, ?)`
      )
      .all(SECRET_APP_ID, OFFLINE_MARKER_APP_ID) as AppKey[];
    const update = db.prepare(
      `UPDATE ${table} SET app_id = ?, app_name = ?, display_title = ''
       WHERE platform = ? AND app_id = ? AND app_name = ?`
    );
    for (const row of rows) {
      if (resolveAppMeta(row.app_id, row.platform, row.app_name).appName !== SECRET_APP_NAME) continue;
      result[key] += update.run(SECRET_APP_ID, SECRET_APP_NAME, row.platform, row.app_id, row.app_name).changes;
    }
  }
  return result;
}
