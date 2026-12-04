// iOS / iPadOS 快捷指令接入的回归测试（直接调用路由处理函数，使用临时 SQLite）。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ld-ios-test-"));
const DEVICES = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u"];

// 自定义映射放在数据库同目录（模拟 Docker 的 /data 卷），不设 CUSTOM_MAPPINGS_FILE
writeFileSync(
  join(dir, "custom-mappings.json"),
  JSON.stringify({ ios: { "映射测试": { name: "改名成功", statusText: "正在测试喵~" } } })
);
delete process.env.CUSTOM_MAPPINGS_FILE;

// 路由模块在 import 时读取环境变量，必须先设置再动态 import
process.env.DB_PATH = join(dir, "test.db");
process.env.HASH_SECRET = "test-secret";
process.env.IOS_IDLE_MINUTES = "30";
process.env.IOS_MAX_SESSION_MINUTES = "240";
process.env.IOS_MIN_SEGMENT_SECONDS = "30";
DEVICES.forEach((d, i) => {
  process.env[`DEVICE_TOKEN_${i + 1}`] = `tok-${d}:dev-${d}:Dev ${d}:ios`;
});
process.env[`DEVICE_TOKEN_${DEVICES.length + 1}`] = "tok-win:dev-win:PC:windows";

let handleReport: (req: Request) => Promise<Response>;
let handleCurrent: (ip: string) => Response;
let handleTimeline: (url: URL) => Response;
let handleHealthWebhook: (req: Request) => Promise<Response>;
let handleHealthData: (req: Request) => Promise<Response>;
let handleConsentPost: (req: Request) => Promise<Response>;
let handleProxy: (url: URL) => Promise<Response>;
let dbmod: typeof import("./db");

beforeAll(async () => {
  dbmod = await import("./db");
  ({ handleReport } = await import("./routes/report"));
  ({ handleCurrent } = await import("./routes/current"));
  ({ handleTimeline } = await import("./routes/timeline"));
  ({ handleHealthWebhook } = await import("./routes/health-webhook"));
  ({ handleHealthData } = await import("./routes/health-data"));
  ({ handleConsentPost } = await import("./routes/consent"));
  ({ handleProxy } = await import("./routes/proxy"));
});

afterAll(() => {
  dbmod?.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

function post(path: string, device: string, body: unknown) {
  return new Request(`http://local${path}`, {
    method: "POST",
    headers: { authorization: `Bearer tok-${device}`, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function report(device: string, body: Record<string, unknown>) {
  const res = await handleReport(post("/api/report", device, body));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** 把设备当前会话整体挪到 minutes 分钟前，并像超时任务那样判离线 */
function ageSession(device: string, minutes: number) {
  const shift = `'-${minutes} minutes'`;
  dbmod.db.run(`UPDATE activities SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at, ${shift})
    WHERE device_id = 'dev-${device}'`);
  dbmod.db.run(`UPDATE device_states SET is_online = 0,
    opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', opened_at, ${shift}),
    last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at, ${shift})
    WHERE device_id = 'dev-${device}'`);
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
    // 两次打开都入库（第一次只有 1 秒，被时间线宽容度隐藏）
    const n = dbmod.db
      .query("SELECT COUNT(*) AS n FROM activities WHERE device_id = 'dev-a' AND app_id = 'Maps'")
      .get() as { n: number };
    expect(n.n).toBe(2);
    const segs = await timeline("a");
    expect(segs.at(-1)!.ended_at).toBeNull(); // 第二次会话进行中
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
    const late = await report("h", { app_id: "微信", timestamp: iso(120_000) });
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

describe("长会话（超过离线超时）", () => {
  test("超时判离线后收到关闭，按真实时长计入", async () => {
    await report("l", { app_id: "原神" });
    ageSession("l", 50);
    const close = await report("l", { app_id: "原神", offline: true });
    expect(close.json.offline).toBe(true);
    const segs = await timeline("l");
    expect(segs.map((s) => s.duration_minutes)).toEqual([50]);
  });

  test("已显式关闭过的会话，重复关闭被忽略", async () => {
    const again = await report("l", { app_id: "原神", offline: true });
    expect(again.json.ignored).toBe(true);
  });

  test("超过会话上限的关闭被忽略，按离线超时结算", async () => {
    await report("m", { app_id: "原神" });
    ageSession("m", 300);
    const close = await report("m", { app_id: "原神", offline: true });
    expect(close.json.ignored).toBe(true);
    const segs = await timeline("m");
    expect(segs[0]!.duration_minutes).toBe(30);
  });

  test("已超时离线的设备不接受无条件离线（*）补记时长", async () => {
    await report("n", { app_id: "原神" });
    ageSession("n", 50);
    const r = await report("n", { app_id: "*", offline: true });
    expect(r.json.ignored).toBe(true);
  });
});

describe("健康数据", () => {
  test("Health Auto Export 同一时段重发时更新数值", async () => {
    const send = (qty: number) =>
      handleHealthWebhook(
        post("/api/health-webhook", "o", {
          data: { metrics: [{ name: "step_count", units: "count",
            data: [{ date: "2026-01-10 10:00:00 +0800", qty }] }] },
        })
      );
    await send(1200);
    await send(3400);
    const rows = dbmod.db
      .query("SELECT value FROM health_records WHERE device_id = 'dev-o' AND type = 'steps'")
      .all() as { value: number }[];
    expect(rows.map((r) => r.value)).toEqual([3400]);
  });

  test("records 里的 null 条目被跳过而不是 500", async () => {
    const res = await handleHealthData(post("/api/health-data", "o", { records: [null] }));
    expect(res.status).toBe(200);
  });
});

describe("输入校验", () => {
  test("请求体不是对象时返回 400", async () => {
    for (const body of ["null", "[]", "42"]) {
      expect((await handleReport(post("/api/report", "p", body))).status).toBe(400);
      expect((await handleConsentPost(post("/api/consent", "p", body))).status).toBe(400);
      expect((await handleHealthData(post("/api/health-data", "p", body))).status).toBe(400);
    }
  });

  test("app_id 超长返回 400 且不入库", async () => {
    const r = await report("p", { app_id: "x".repeat(161) });
    expect(r.status).toBe(400);
    const n = dbmod.db
      .query("SELECT COUNT(*) AS n FROM activities WHERE device_id = 'dev-p'")
      .get() as { n: number };
    expect(n.n).toBe(0);
  });
});

describe("多面板代理", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let internal: ReturnType<typeof Bun.serve>;
  let internalHit = false;

  beforeAll(() => {
    internal = Bun.serve({ port: 0, fetch() { internalHit = true; return new Response("secret"); } });
    upstream = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/current") {
          // 跨主机跳转（127.0.0.1 → localhost 视为不同主机名）
          return Response.redirect(`http://localhost:${internal.port}/admin`, 302);
        }
        if (path === "/api/health-data") {
          // 同主机跳转（模拟 http→https 升级这类），应被跟随
          return Response.redirect(`http://127.0.0.1:${upstream.port}/api/timeline`, 301);
        }
        if (path === "/api/config") {
          // 无 content-length 的流式大响应
          const chunk = new Uint8Array(256 * 1024);
          let sent = 0;
          return new Response(new ReadableStream({
            pull(c) { if (sent++ < 40) c.enqueue(chunk); else c.close(); },
          }));
        }
        return Response.json({ ok: true });
      },
    });
    process.env.EXTERNAL_DASHBOARDS = JSON.stringify([
      { id: "friend", name: "Friend", url: `http://127.0.0.1:${upstream.port}` },
    ]);
  });

  afterAll(() => {
    upstream?.stop(true);
    internal?.stop(true);
    delete process.env.EXTERNAL_DASHBOARDS;
  });

  const proxy = (endpoint: string) =>
    handleProxy(new URL(`http://local/api/proxy?dashboard_id=friend&endpoint=${endpoint}`));

  test("跟随同主机重定向（好友面板 http→https 升级）", async () => {
    const res = await proxy("health-data");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("不跟随跨主机重定向", async () => {
    const res = await proxy("current");
    expect(res.status).toBe(502);
    expect(internalHit).toBe(false);
  });

  test("超大响应边读边截断", async () => {
    expect((await proxy("config")).status).toBe(502);
  });

  test("正常响应照常转发", async () => {
    const res = await proxy("timeline");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("时间线宽容度（30 秒）", () => {
  const min = (m: number) => m * 60_000;

  test("夹在同一 App 中间的短段被吸收，两侧合并", async () => {
    insertRaw("r", "微信", iso(min(8)));
    insertRaw("r", "B站", iso(min(3)));
    insertRaw("r", "微信", iso(min(3) - 3_000)); // B站 只停留 3 秒
    insertRaw("r", "__offline__", iso(min(1)));
    const segs = await timeline("r");
    expect(segs.map((s) => [s.app_id, s.duration_minutes])).toEqual([["微信", 7]]);
  });

  test("一串连续短段同样吸收", async () => {
    insertRaw("s", "微信", iso(min(10)));
    insertRaw("s", "B站", iso(min(5)));
    insertRaw("s", "QQ", iso(min(5) - 3_000));
    insertRaw("s", "微信", iso(min(5) - 8_000));
    insertRaw("s", "__offline__", iso(min(2)));
    const segs = await timeline("s");
    expect(segs.map((s) => [s.app_id, s.duration_minutes])).toEqual([["微信", 8]]);
  });

  test("两侧不同 App 时只隐藏短段，不合并", async () => {
    insertRaw("t", "微信", iso(min(10)));
    insertRaw("t", "B站", iso(min(5)));
    insertRaw("t", "原神", iso(min(5) - 5_000));
    insertRaw("t", "__offline__", iso(min(1)));
    const segs = await timeline("t");
    expect(segs.map((s) => s.app_id)).toEqual(["微信", "原神"]);
  });

  test("进行中的短段保留（就是现在在用的 App）", async () => {
    insertRaw("u", "微信", iso(min(5)));
    insertRaw("u", "B站", iso(5_000));
    const segs = await timeline("u");
    expect(segs.map((s) => s.app_id)).toEqual(["微信", "B站"]);
    expect(segs[1]!.ended_at).toBeNull();
  });
});

describe("自定义应用映射", () => {
  test("默认读取数据库同目录（Docker 的 /data 卷）的 custom-mappings.json", async () => {
    await report("q", { app_id: "映射测试" });
    const dev = await deviceState("q");
    expect(dev!.app_name).toBe("改名成功");
    expect(dev!.status_text).toBe("正在测试喵~");
  });
});
