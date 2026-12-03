// iOS / iPadOS 快捷指令接入的回归测试（直接调用路由处理函数，使用临时 SQLite）。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ld-ios-test-"));
const DEVICES = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];

// 路由模块在 import 时读取环境变量，必须先设置再动态 import
process.env.DB_PATH = join(dir, "test.db");
process.env.HASH_SECRET = "test-secret";
process.env.IOS_IDLE_MINUTES = "30";
DEVICES.forEach((d, i) => {
  process.env[`DEVICE_TOKEN_${i + 1}`] = `tok-${d}:dev-${d}:Dev ${d}:ios`;
});
process.env[`DEVICE_TOKEN_${DEVICES.length + 1}`] = "tok-win:dev-win:PC:windows";

let handleReport: (req: Request) => Promise<Response>;
let handleCurrent: (ip: string) => Response;
let handleTimeline: (url: URL) => Response;
let dbmod: typeof import("./db");

beforeAll(async () => {
  dbmod = await import("./db");
  ({ handleReport } = await import("./routes/report"));
  ({ handleCurrent } = await import("./routes/current"));
  ({ handleTimeline } = await import("./routes/timeline"));
});

afterAll(() => {
  dbmod?.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

async function report(device: string, body: Record<string, unknown>) {
  const res = await handleReport(
    new Request("http://local/api/report", {
      method: "POST",
      headers: { authorization: `Bearer tok-${device}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function current() {
  return (await handleCurrent("127.0.0.1").json()) as {
    devices: Record<string, any>[];
    recent_activities: Record<string, any>[];
  };
}

async function deviceState(device: string) {
  return (await current()).devices.find((d) => d.device_id === `dev-${device}`);
}

async function timeline(device: string, date?: string, tz = 0) {
  const day = date ?? new Date().toISOString().slice(0, 10);
  const res = handleTimeline(
    new URL(`http://local/api/timeline?date=${day}&tz=${tz}&device_id=dev-${device}`)
  );
  return ((await res.json()) as { segments: Record<string, any>[] }).segments;
}

/** 直接写入一条活动（用于构造任意时间点的历史） */
function insertRaw(device: string, appId: string, startedAt: string) {
  dbmod.insertActivity.run(
    `dev-${device}`, `Dev ${device}`, "ios", appId, appId, "", "",
    `raw:${crypto.randomUUID()}`, 0, startedAt
  );
}

describe("iOS 会话", () => {
  test("快速关闭→重开同一 App 不丢会话（不走 10 秒去重）", async () => {
    await report("a", { app_id: "Maps", timestamp: iso(4000) });
    await report("a", { app_id: "Maps", offline: true, timestamp: iso(3000) });
    await report("a", { app_id: "Maps", timestamp: iso(2000) });
    const segs = await timeline("a");
    expect(segs.length).toBe(2);
    expect(segs[1]!.ended_at).toBeNull(); // 第二次会话进行中
  });

  test("重复的打开事件合并为一段", async () => {
    insertRaw("b", "Maps", iso(5 * 60_000));
    insertRaw("b", "Maps", iso(2 * 60_000));
    insertRaw("b", "__offline__", iso(0));
    const segs = await timeline("b");
    expect(segs.length).toBe(1);
    expect(segs[0]!.duration_minutes).toBe(5);
  });

  test("无关闭事件时按超时点结算最后一段", async () => {
    insertRaw("c", "Safari", iso(120 * 60_000));
    const segs = await timeline("c");
    expect(segs[0]!.duration_minutes).toBe(30);
    expect(segs[0]!.ended_at).not.toBeNull();
  });

  test("未到超时点的最后一段视为进行中，时长算到现在", async () => {
    insertRaw("d", "微信", iso(10 * 60_000));
    const segs = await timeline("d");
    expect(segs[0]!.ended_at).toBeNull();
    expect(segs[0]!.duration_minutes).toBe(10);
  });

  test("跨午夜会话按日界线切分（UTC+8 用户）", async () => {
    // 本地 2026-01-09 23:55 打开、01-10 00:05 关闭；UTC+8 → UTC 15:55 / 16:05
    insertRaw("e", "原神", "2026-01-09T15:55:00.000Z");
    insertRaw("e", "__offline__", "2026-01-09T16:05:00.000Z");
    const day1 = await timeline("e", "2026-01-09", -480);
    const day2 = await timeline("e", "2026-01-10", -480);
    expect(day1.map((s) => s.duration_minutes)).toEqual([5]);
    expect(day1[0]!.ended_at).toBe("2026-01-09T16:00:00.000Z");
    expect(day2.map((s) => s.duration_minutes)).toEqual([5]);
    expect(day2[0]!.started_at).toBe("2026-01-09T16:00:00.000Z");
  });
});

describe("关闭事件匹配", () => {
  test("两个私密 App 间切换，前一个的迟到关闭被忽略", async () => {
    await report("f", { app_id: "招商银行" });
    await report("f", { app_id: "Bitwarden" });
    const late = await report("f", { app_id: "招商银行", offline: true });
    expect(late.json.ignored).toBe(true);
    expect((await deviceState("f"))!.is_online).toBe(1);
    const own = await report("f", { app_id: "Bitwarden", offline: true });
    expect(own.json.offline).toBe(true);
  });

  test("同一 App 重开后，早于新会话的迟到关闭被忽略", async () => {
    await report("g", { app_id: "Maps", timestamp: iso(10_000) });
    await report("g", { app_id: "Maps", timestamp: iso(2_000) }); // 重开先到
    const late = await report("g", { app_id: "Maps", offline: true, timestamp: iso(8_000) });
    expect(late.json.ignored).toBe(true);
    expect((await deviceState("g"))!.is_online).toBe(1);
  });

  test("迟到的旧打开只补进历史，不覆盖当前状态", async () => {
    await report("h", { app_id: "B站", timestamp: iso(1_000) });
    const late = await report("h", { app_id: "微信", timestamp: iso(3_000) });
    expect(late.json.stale).toBe(true);
    expect((await deviceState("h"))!.app_id).toBe("B站");
    const segs = await timeline("h");
    expect(segs.map((s) => s.app_id)).toEqual(["微信", "B站"]);
  });

  test("app_id 为 * 时无条件离线", async () => {
    await report("i", { app_id: "原神" });
    const r = await report("i", { app_id: "*", offline: true });
    expect(r.json.offline).toBe(true);
    expect((await deviceState("i"))!.is_online).toBe(0);
  });
});

describe("离线写入的原子性", () => {
  test("离线标记写入失败时回滚并返回可重试错误", async () => {
    // timestamp 只接受 ±5 分钟内，取 4 分钟前
    await report("j", { app_id: "Maps", timestamp: iso(4 * 60_000) });
    dbmod.db.run(`CREATE TRIGGER fail_marker BEFORE INSERT ON activities
      WHEN NEW.app_id = '__offline__' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const failed = await report("j", { app_id: "Maps", offline: true });
    expect(failed.status).toBe(503);
    expect(failed.json.retryable).toBe(true);
    expect((await deviceState("j"))!.is_online).toBe(1); // 状态未被改动
    dbmod.db.run("DROP TRIGGER fail_marker");

    const retried = await report("j", { app_id: "Maps", offline: true });
    expect(retried.json.offline).toBe(true);
    const segs = await timeline("j");
    expect(segs[0]!.duration_minutes).toBe(4); // 不是 30
  });
});

describe("私密应用匿名化", () => {
  for (const appId of ["Bitwarden", "com.8bit.bitwarden", "com.cmbchina.MPBBank"]) {
    test(`按 ${appId} 上报不泄露原始标识`, async () => {
      await report("k", { app_id: appId });
      const cur = await current();
      const dev = cur.devices.find((d) => d.device_id === "dev-k")!;
      expect(dev.app_id).toBe("private");
      expect(dev.app_name).toBe("私密应用");
      expect(dev.match_key).toBeUndefined();
      expect(dev.opened_at).toBeUndefined();
      const leaked = JSON.stringify(cur).toLowerCase();
      expect(leaked).not.toContain("bitwarden");
      expect(leaked).not.toContain("cmbchina");
    });
  }
});

describe("其他平台不受影响", () => {
  test("Windows 同标题心跳仍按 10 秒窗口去重", async () => {
    for (let i = 0; i < 3; i++) {
      await report("win", { app_id: "chrome.exe", window_title: "t" });
    }
    const n = dbmod.db
      .query("SELECT COUNT(*) AS n FROM activities WHERE device_id = 'dev-win'")
      .get() as { n: number };
    expect(n.n).toBe(1);
  });
});
