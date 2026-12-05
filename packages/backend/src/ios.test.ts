// iOS / iPadOS 快捷指令接入的回归测试（直接调用路由处理函数，使用临时 SQLite）。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ld-ios-test-"));
const DEVICES = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "aa", "ab", "ac", "ad", "ae", "af", "ag", "ah", "ai", "aj", "ak", "al", "am", "an", "ao", "ap", "aq", "ar", "as", "at", "au", "av", "aw", "ax", "ay", "p1", "p2", "p3", "p4", "p5", "p6"];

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
// 离线宽限期：原有用例按"关闭即离线"写，统一设 0；宽限期用例里临时改它
process.env.IOS_OFFLINE_GRACE_SECONDS = "0";
DEVICES.forEach((d, i) => {
  process.env[`DEVICE_TOKEN_${i + 1}`] = `tok-${d}:dev-${d}:Dev ${d}:ios`;
});
process.env[`DEVICE_TOKEN_${DEVICES.length + 1}`] = "tok-win:dev-win:PC:windows";
process.env[`DEVICE_TOKEN_${DEVICES.length + 2}`] = "tok-win2:dev-win2:PC2:windows";
process.env[`DEVICE_TOKEN_${DEVICES.length + 3}`] = "tok-win3:dev-win3:PC3:windows";
process.env[`DEVICE_TOKEN_${DEVICES.length + 4}`] = "tok-win4:dev-win4:PC4:windows";
process.env[`DEVICE_TOKEN_${DEVICES.length + 5}`] = "tok-win5:dev-win5:PC5:windows";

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
const min = (m: number) => m * 60_000;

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
    `raw:${crypto.randomUUID()}`, 0, startedAt, ""
  );
}

/** 直接写入一条带 match_key 的 iOS 事件（打开，或 appId 为 __offline__ 的关闭标记） */
function insertEvent(device: string, appId: string, startedAt: string, keyApp: string = appId) {
  dbmod.insertIosEvent.run(
    `dev-${device}`, `Dev ${device}`, "ios", appId, appId === "__offline__" ? "" : appId, "",
    `raw:${crypto.randomUUID()}`, 0, startedAt, dbmod.hmacTitle(`app:${keyApp.toLowerCase()}`)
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
    // 显式时间戳：不带时间戳时两次请求可能落在同一毫秒，测试会随机失败。
    // 关闭比 Bitwarden 打开晚 20 秒，超出切换容差（IOS_SWITCH_JITTER_MS），应被忽略
    await report("f", { app_id: "招商银行", timestamp: iso(60_000) });
    await report("f", { app_id: "Bitwarden", timestamp: iso(40_000) });
    const late = await report("f", { app_id: "招商银行", offline: true, timestamp: iso(20_000) });
    expect(late.json.ignored).toBe(true);
    expect((await deviceState("f"))!.is_online).toBe(1);
    const own = await report("f", { app_id: "Bitwarden", offline: true });
    expect(own.json.offline).toBe(true);
  });

  test("同一 App 重开后，迟到的旧关闭只补历史，不把新会话打成离线", async () => {
    await report("g", { app_id: "Maps", timestamp: iso(10_000) });
    await report("g", { app_id: "Maps", timestamp: iso(2_000) }); // 重开先到
    const late = await report("g", { app_id: "Maps", offline: true, timestamp: iso(8_000) });
    expect(late.json.closed).toBe(true); // 封口的是第一次会话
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
    // 打开明确早于 *：同一毫秒时按"先关闭、再打开"，* 不结束这次会话
    await report("i", { app_id: "原神", timestamp: iso(1_000) });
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
    expect(close.json.closed).toBe(true); // 设备已因超时离线，只补时长
    expect(close.json.ignored).toBeUndefined();
    const segs = await timeline("l");
    expect(segs.map((s) => s.duration_minutes)).toEqual([50]);
  });

  test("已显式关闭过的会话，重复关闭被忽略", async () => {
    // 晚于上一次关闭（不带时间戳可能与上一条同一毫秒，被识别成重试 duplicate）
    const again = await report("l", {
      app_id: "原神",
      offline: true,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
    });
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
        const q = new URL(req.url).searchParams;
        if (path === "/api/health-data" && !q.has("v")) {
          // 同源、同路径（只补了查询参数）→ 应跟随
          return Response.redirect(`http://127.0.0.1:${upstream.port}/api/health-data?v=1`, 301);
        }
        if (path === "/api/timeline" && q.get("hop") === "path") {
          // 同主机但换路径 → 拒绝
          return Response.redirect(`http://127.0.0.1:${upstream.port}/admin`, 302);
        }
        if (path === "/api/timeline" && q.get("hop") === "port") {
          // 同主机同路径但换端口（同机其他服务）→ 拒绝
          return Response.redirect(`http://127.0.0.1:${internal.port}/api/timeline`, 302);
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

  test("跟随同源、同路径的重定向", async () => {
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

describe("代理重定向收紧", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let other: ReturnType<typeof Bun.serve>;
  let otherHit = false;
  beforeAll(() => {
    other = Bun.serve({ port: 0, fetch() { otherHit = true; return Response.json({ leaked: true }); } });
    upstream = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/api/current") return Response.redirect(`http://127.0.0.1:${upstream.port}/admin`, 302);
        if (u.pathname === "/api/timeline") return Response.redirect(`http://127.0.0.1:${other.port}/api/timeline`, 302);
        return Response.json({ ok: true });
      },
    });
    process.env.EXTERNAL_DASHBOARDS = JSON.stringify([
      { id: "f2", name: "F2", url: `http://127.0.0.1:${upstream.port}` },
    ]);
  });
  afterAll(() => {
    upstream?.stop(true);
    other?.stop(true);
    delete process.env.EXTERNAL_DASHBOARDS;
  });
  const proxy = (endpoint: string) =>
    handleProxy(new URL(`http://local/api/proxy?dashboard_id=f2&endpoint=${endpoint}`));

  test("同主机换路径被拒绝", async () => {
    expect((await proxy("current")).status).toBe(502);
  });
  test("同主机换端口（同机其他服务）被拒绝", async () => {
    expect((await proxy("timeline")).status).toBe(502);
    expect(otherHit).toBe(false);
  });
});

describe("私密应用：历史数据与真实 bundle id", () => {
  test("升级前落库的原始 ID 在所有公开接口中都被匿名", async () => {
    // 模拟旧版本写入：app_id 原样落库
    insertRaw("v", "com.8bit.bitwarden", iso(min(5)));
    dbmod.db.run(`INSERT INTO device_states (device_id, device_name, platform, app_id, app_name,
      display_title, last_seen_at, extra, is_online)
      VALUES ('dev-v', 'Dev v', 'ios', 'com.8bit.bitwarden', 'com.8bit.bitwarden', '某标题', ?, '{}', 1)`,
      [new Date().toISOString()]);
    const cur = await current();
    const segs = await timeline("v");
    const all = JSON.stringify({ cur, segs }).toLowerCase();
    expect(all).not.toContain("bitwarden");
    expect(cur.devices.find((d) => d.device_id === "dev-v")!.app_id).toBe("private");
    expect(segs[0]!.app_id).toBe("private");
  });

  test("启动清理把库里的原始 ID 改写为 private", async () => {
    const { scrubPrivateAppIds } = await import("./services/scrub-private");
    const r = scrubPrivateAppIds();
    expect(r.activities).toBeGreaterThan(0);
    expect(r.deviceStates).toBeGreaterThan(0);
    const left = dbmod.db
      .query("SELECT COUNT(*) AS n FROM activities WHERE lower(app_id) LIKE '%bitwarden%'")
      .get() as { n: number };
    expect(left.n).toBe(0);
  });

  test("启动清理遇到唯一索引冲突：不报错、不删记录，私密时长不算给别的 App", async () => {
    // 同一 10 秒窗口：私密应用 → Maps → Bitwarden（旧数据，原始 ID），一分钟后切到 Mail
    const base = Date.now() - min(5);
    const at = (ms: number) => new Date(base + ms).toISOString();
    const ins = `INSERT INTO activities (device_id, device_name, platform, app_id, app_name,
      window_title, display_title, title_hash, time_bucket, started_at)
      VALUES ('dev-win2', 'PC2', 'windows', ?, ?, '', '', ?, 42, ?)`;
    dbmod.db.run(ins, ["private", "私密应用", "same-hash", at(0)]);
    dbmod.db.run(ins, ["Maps", "Maps", "maps-hash", at(2_000)]);
    dbmod.db.run(ins, ["com.x8bit.bitwarden", "Bitwarden", "same-hash", at(5_000)]);
    dbmod.db.run(ins, ["Mail", "Mail", "mail-hash", at(65_000)]);
    const { scrubPrivateAppIds } = await import("./services/scrub-private");
    expect(() => scrubPrivateAppIds()).not.toThrow();
    const rows = dbmod.db
      .query("SELECT app_id FROM activities WHERE device_id = 'dev-win2' ORDER BY started_at")
      .all() as { app_id: string }[];
    expect(rows.map((r) => r.app_id)).toEqual(["private", "Maps", "private", "Mail"]);
    const segs = await timeline("win2");
    const minutes = (id: string) =>
      segs.filter((x) => x.app_id === id).reduce((n, x) => n + x.duration_minutes, 0);
    expect([minutes("private"), minutes("Maps")]).toEqual([1, 0]);
  });

  test("App Store 核实过的真实 bundle id 全部匿名", async () => {
    const { KNOWN_SECRET_BUNDLE_IDS } = await import("./services/privacy-tiers");
    for (const id of KNOWN_SECRET_BUNDLE_IDS) {
      await report("w", { app_id: id });
      const dev = await deviceState("w");
      expect([id, dev!.app_id, dev!.app_name]).toEqual([id, "private", "私密应用"]);
    }
  });
});

describe("事件顺序与重试", () => {
  test("同一秒「关 A、开 B」：B 的时长不丢（B 先到或后到都一样）", async () => {
    for (const [dev, bFirst] of [["x", false], ["y", true]] as const) {
      const t0 = iso(4 * 60_000);
      const t1 = new Date(Date.now() - 3 * 60_000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
      await report(dev, { app_id: "A", timestamp: t0 });
      if (bFirst) {
        await report(dev, { app_id: "B", timestamp: t1 });
        await report(dev, { app_id: "A", offline: true, timestamp: t1 });
      } else {
        await report(dev, { app_id: "A", offline: true, timestamp: t1 });
        await report(dev, { app_id: "B", timestamp: t1 });
      }
      await report(dev, { app_id: "B", offline: true, timestamp: iso(60_000) });
      const segs = await timeline(dev);
      expect(segs.map((s) => [s.app_id, s.duration_minutes])).toEqual([["A", 1], ["B", 2]]);
    }
  });

  test("关闭后重试旧的打开请求：不复活、不重复入库", async () => {
    const t = iso(2 * 60_000);
    await report("z", { app_id: "Books", timestamp: t });
    await report("z", { app_id: "Books", offline: true, timestamp: iso(60_000) });
    const retry = await report("z", { app_id: "Books", timestamp: t });
    expect(retry.json.duplicate).toBe(true);
    expect((await deviceState("z"))!.is_online).toBe(0);
    const n = dbmod.db
      .query("SELECT COUNT(*) AS n FROM activities WHERE device_id = 'dev-z' AND app_id = 'Books'")
      .get() as { n: number };
    expect(n.n).toBe(1);
  });

  test("下一个 App 先到、上一个的关闭后到：上一段按真实时长补齐", async () => {
    await report("aa", { app_id: "Maps", timestamp: iso(4 * 60_000) });
    ageSession("aa", 90); // Maps 已经开了 94 分钟（设备也因超时离线）
    await report("aa", { app_id: "Safari", timestamp: iso(1_000) });
    const late = await report("aa", { app_id: "Maps", offline: true, timestamp: iso(2_000) });
    expect(late.json.closed).toBe(true);
    const dev = await deviceState("aa");
    expect([dev!.app_id, dev!.is_online]).toEqual(["Safari", 1]); // 当前状态不受影响
    const maps = (await timeline("aa")).find((s) => s.app_id === "Maps")!;
    expect(maps.duration_minutes).toBe(94); // 不是默认的 30（测试中 IDLE=30）
  });

  test("切换 App 时「关 A」比「开 B」晚一秒：B 保持在线、时长不丢（先到后到都一样）", async () => {
    for (const [dev, closeFirst] of [["ab", true], ["ac", false]] as const) {
      await report(dev, { app_id: "微信", timestamp: iso(4 * 60_000) });
      const openB = () => report(dev, { app_id: "哔哩哔哩", timestamp: iso(2 * 60_000) });
      const closeA = () => report(dev, { app_id: "微信", offline: true, timestamp: iso(2 * 60_000 - 1_000) });
      if (closeFirst) {
        await closeA();
        expect((await openB()).json.stale).toBeUndefined();
      } else {
        await openB();
        await closeA();
      }
      const state = await deviceState(dev);
      expect([state!.app_id, state!.is_online]).toEqual(["哔哩哔哩", 1]);
      const segs = await timeline(dev);
      expect(segs.map((s) => [s.app_id, s.duration_minutes, s.ended_at === null])).toEqual([
        ["微信", 2, false],
        ["哔哩哔哩", 2, true],
      ]);
      // 之后正常关闭 B：不能被 A 的错位标记挡住
      const closeB = await report(dev, { app_id: "哔哩哔哩", offline: true, timestamp: iso(60_000) });
      expect(closeB.json.offline).toBe(true);
      expect((await deviceState(dev))!.is_online).toBe(0);
      const after = await timeline(dev);
      expect(after.map((s) => [s.app_id, s.duration_minutes, s.ended_at === null])).toEqual([
        ["微信", 2, false],
        ["哔哩哔哩", 1, false],
      ]);
    }
  });

  test("无条件离线（*）之后迟到的别的 App 的打开：记为最新会话但立即离线，不重新上线", async () => {
    await report("ad", { app_id: "微信", timestamp: iso(4 * 60_000) });
    expect((await report("ad", { app_id: "*", offline: true, timestamp: iso(2 * 60_000) })).json.offline).toBe(true);
    const late = await report("ad", { app_id: "哔哩哔哩", timestamp: iso(3 * 60_000) });
    expect(late.json.closed).toBe(true);
    const state = await deviceState("ad");
    expect([state!.app_id, state!.is_online]).toEqual(["哔哩哔哩", 0]);
    // 历史照常补齐：微信 4→3 分钟前，B站 3→2 分钟前（被 * 结束）
    const segs = await timeline("ad");
    expect(segs.map((s) => [s.app_id, s.duration_minutes])).toEqual([["微信", 1], ["哔哩哔哩", 1]]);
  });

  test("午夜前切换 App、A 的错位关闭标记落在最后：次日时间线仍有 B", async () => {
    // UTC+8 本地 2026-01-11 23:50 开微信，23:59:58 开B站，23:59:59 微信的关闭（错位）
    insertEvent("ae", "微信", "2026-01-11T15:50:00.000Z");
    insertEvent("ae", "哔哩哔哩", "2026-01-11T15:59:58.000Z");
    insertEvent("ae", "__offline__", "2026-01-11T15:59:59.000Z", "微信");
    const day1 = await timeline("ae", "2026-01-11", -480);
    const day2 = await timeline("ae", "2026-01-12", -480);
    expect(day1[0]!.app_id).toBe("微信");
    expect(day1[0]!.duration_minutes).toBe(10);
    // B 没有关闭：按超时（测试中 IDLE=30）结算，次日部分约 30 分钟
    expect(day2.map((s) => [s.app_id, s.duration_minutes])).toEqual([["哔哩哔哩", 30]]);
  });

  test("Windows 心跳中断后才收到显式关闭：仍按心跳规则只记 1 分钟", async () => {
    await report("win3", { app_id: "Maps", timestamp: iso(4 * 60_000) });
    await report("win3", { app_id: "Maps", offline: true, timestamp: iso(60_000) });
    const segs = await timeline("win3");
    expect(segs.map((s) => [s.app_id, s.duration_minutes])).toEqual([["Maps", 1]]);
  });

  test("无条件离线（*）与打开同一时刻：先关闭再打开，状态与时间线一致（与送达顺序无关）", async () => {
    for (const [dev, openFirst] of [["ag", true], ["ah", false]] as const) {
      const t = new Date(Date.now() - 2 * 60_000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
      await report(dev, { app_id: "微信", timestamp: iso(4 * 60_000) });
      const open = () => report(dev, { app_id: "哔哩哔哩", timestamp: t });
      const all = () => report(dev, { app_id: "*", offline: true, timestamp: t });
      if (openFirst) {
        await open();
        await all();
      } else {
        await all();
        await open();
      }
      const state = await deviceState(dev);
      expect([state!.app_id, state!.is_online]).toEqual(["哔哩哔哩", 1]);
      const segs = await timeline(dev);
      expect(segs.map((s) => [s.app_id, s.ended_at === null])).toEqual([
        ["微信", false],
        ["哔哩哔哩", true],
      ]);
    }
  });

  test("设备已离线时的无条件离线（*）也要记下：迟到的打开不上线，时间线在 * 处截止", async () => {
    await report("ai", { app_id: "微信", timestamp: iso(4 * 60_000) });
    await report("ai", { app_id: "微信", offline: true, timestamp: iso(3 * 60_000) });
    expect((await report("ai", { app_id: "*", offline: true, timestamp: iso(60_000) })).json.ignored).toBe(true);
    const late = await report("ai", { app_id: "哔哩哔哩", timestamp: iso(2 * 60_000) });
    expect(late.json.closed).toBe(true);
    expect((await deviceState("ai"))!.is_online).toBe(0);
    const segs = await timeline("ai");
    expect(segs.map((s) => [s.app_id, s.duration_minutes, s.ended_at === null])).toEqual([
      ["微信", 1, false],
      ["哔哩哔哩", 1, false], // 不是按超时记 30 分钟
    ]);
  });

  test("新设备的第一条请求就是 *：之后补到的更早的打开不上线", async () => {
    expect((await report("aj", { app_id: "*", offline: true, timestamp: iso(60_000) })).json.ignored).toBe(true);
    const late = await report("aj", { app_id: "哔哩哔哩", timestamp: iso(2 * 60_000) });
    expect(late.json.closed).toBe(true);
    expect((await deviceState("aj"))!.is_online).toBe(0);
    const segs = await timeline("aj");
    expect(segs.map((s) => [s.app_id, s.duration_minutes])).toEqual([["哔哩哔哩", 1]]);
  });

  test("关闭先于它自己的打开送达：打开补到后不显示在线，按真实时长计入", async () => {
    await report("ak", { app_id: "微信", timestamp: iso(4 * 60_000) });
    await report("ak", { app_id: "微信", offline: true, timestamp: iso(3 * 60_000) });
    // B 在 2 分钟前打开、1 分钟前关闭，关闭先到
    expect((await report("ak", { app_id: "哔哩哔哩", offline: true, timestamp: iso(60_000) })).json.ignored).toBe(true);
    const open = await report("ak", { app_id: "哔哩哔哩", timestamp: iso(2 * 60_000) });
    expect(open.json.closed).toBe(true);
    const state = await deviceState("ak");
    expect([state!.app_id, state!.is_online]).toEqual(["哔哩哔哩", 0]);
    const segs = await timeline("ak");
    expect(segs.map((s) => [s.app_id, s.duration_minutes, s.ended_at === null])).toEqual([
      ["微信", 1, false],
      ["哔哩哔哩", 1, false],
    ]);
  });

  test("同一 App 上次已超时，这次的关闭先于打开送达：不显示在线，只记真实时长", async () => {
    await report("al", { app_id: "Books", timestamp: iso(0) });
    ageSession("al", 300); // 5 小时前打开、早已超时（测试中 MAX_SESSION=240）
    // 今天 2 分钟前重开、1 分钟前关闭；关闭先到，此刻只能匹配到 5 小时前那次
    expect((await report("al", { app_id: "Books", offline: true, timestamp: iso(60_000) })).json.ignored).toBe(true);
    const open = await report("al", { app_id: "Books", timestamp: iso(2 * 60_000) });
    expect(open.json.closed).toBe(true);
    expect((await deviceState("al"))!.is_online).toBe(0);
    const today = (await timeline("al")).at(-1)!;
    expect([today.duration_minutes, today.ended_at === null]).toEqual([1, false]);
  });

  test("Windows：对应不上的关闭（返回 ignored）不会截断别的 App 的时长", async () => {
    await report("win4", { app_id: "Maps", window_title: "a", timestamp: iso(3 * 60_000) });
    const r = await report("win4", { app_id: "Mail", offline: true, timestamp: iso(3 * 60_000 - 1_000) });
    expect(r.json.ignored).toBe(true);
    await report("win4", { app_id: "Maps", window_title: "b", timestamp: iso(2 * 60_000) });
    const segs = await timeline("win4");
    expect(segs[0]!.app_id).toBe("Maps");
    expect(segs[0]!.duration_minutes).toBe(1);
  });

  test("从过渡版本升级：closed_all_at 迁移成离线标记，且不出现在公开接口", async () => {
    const { Database } = await import("bun:sqlite");
    const up = mkdtempSync(join(tmpdir(), "ld-upgrade-"));
    const env = {
      ...process.env,
      DB_PATH: join(up, "u.db"),
      HASH_SECRET: "test-secret",
      DEVICE_TOKEN_1: "tok-u:dev-u:Dev u:ios",
    };
    for (let i = 2; i <= 40; i++) delete (env as Record<string, string | undefined>)[`DEVICE_TOKEN_${i}`];
    const run = (code: string) => {
      const file = join(up, `s${crypto.randomUUID()}.ts`);
      writeFileSync(file, code);
      const r = Bun.spawnSync(["bun", file], { env, cwd: up });
      expect(r.exitCode).toBe(0);
      return r.stdout.toString();
    };
    const src = import.meta.dir;
    run(`await import(${JSON.stringify(join(src, "db.ts"))});`); // 建表
    // 模拟过渡版本：设备已离线时收到 1 分钟前的 *，只写了状态列
    const raw = new Database(env.DB_PATH);
    raw.run("ALTER TABLE device_states ADD COLUMN closed_all_at TEXT DEFAULT ''");
    raw.run(
      `INSERT INTO device_states (device_id, device_name, platform, app_id, app_name, window_title,
        display_title, last_seen_at, extra, is_online, closed_all_at)
       VALUES ('dev-u', 'Dev u', 'ios', '微信', '微信', '', '', ?, '{}', 0, ?)`,
      [iso(3 * 60_000), iso(60_000)]
    );
    raw.close();
    const out = run(`
      const { handleCurrent } = await import(${JSON.stringify(join(src, "routes/current.ts"))});
      const { handleReport } = await import(${JSON.stringify(join(src, "routes/report.ts"))});
      const before = await handleCurrent("127.0.0.1").json();
      const res = await handleReport(new Request("http://l/api/report", {
        method: "POST", headers: { authorization: "Bearer tok-u" },
        body: JSON.stringify({ app_id: "哔哩哔哩", timestamp: ${JSON.stringify(iso(90_000))} }),
      }));
      const after = await handleCurrent("127.0.0.1").json();
      console.log(JSON.stringify({ before, report: await res.json(), after }));
    `);
    rmSync(up, { recursive: true, force: true });
    const { before, report: rep, after } = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(JSON.stringify(before)).not.toContain("closed_all_at");
    expect(rep.closed).toBe(true);
    expect(after.devices.find((d: any) => d.device_id === "dev-u").is_online).toBe(0);
  });

  test("升级前的打开记录（无 match_key）：别的 App 的关闭不会挡住它真正的关闭", async () => {
    // 模拟旧版本写入：打开记录和设备状态都没有 match_key
    const openAt = iso(4 * 60_000);
    insertRaw("am", "Books", openAt);
    dbmod.db.run(
      `INSERT INTO device_states (device_id, device_name, platform, app_id, app_name, window_title,
        display_title, last_seen_at, extra, is_online, opened_at)
       VALUES ('dev-am', 'Dev am', 'ios', 'Books', 'Books', '', '', ?, '{}', 1, ?)`,
      [openAt, openAt]
    );
    const mail = await report("am", { app_id: "Mail", offline: true, timestamp: iso(4 * 60_000 - 1_000) });
    expect(mail.json.ignored).toBe(true);
    const books = await report("am", { app_id: "Books", offline: true, timestamp: iso(60_000) });
    expect(books.json.offline).toBe(true);
    expect((await deviceState("am"))!.is_online).toBe(0);
    const segs = await timeline("am");
    expect(segs.map((s) => [s.app_id, s.duration_minutes, s.ended_at === null])).toEqual([["Books", 3, false]]);
  });

  test("用 e332006 生成的真实旧库升级：关闭 Books 后设备离线，时长正确", async () => {
    // __fixtures__/e332006-books-open.db：用 e332006 的代码上报一次 Books 打开后的数据库
    // （activities 没有 match_key，device_states 没有 opened_at）。时间平移到 4 分钟前。
    const { Database } = await import("bun:sqlite");
    const { copyFileSync } = await import("node:fs");
    const up = mkdtempSync(join(tmpdir(), "ld-e332006-"));
    const dbFile = join(up, "u.db");
    copyFileSync(join(import.meta.dir, "__fixtures__", "e332006-books-open.db"), dbFile);
    const openAt = iso(4 * 60_000);
    const raw = new Database(dbFile);
    expect(raw.query("SELECT name FROM pragma_table_info('device_states') WHERE name = 'opened_at'").get()).toBeNull();
    raw.run("UPDATE activities SET started_at = ?", [openAt]);
    raw.run("UPDATE device_states SET last_seen_at = ?", [openAt]);
    raw.close();

    const env = { ...process.env, DB_PATH: dbFile, HASH_SECRET: "test-secret", DEVICE_TOKEN_1: "tok-u:dev-u:Dev u:ios" };
    for (let i = 2; i <= 40; i++) delete (env as Record<string, string | undefined>)[`DEVICE_TOKEN_${i}`];
    const file = join(up, "run.ts");
    const src = import.meta.dir;
    writeFileSync(file, `
      const { handleReport } = await import(${JSON.stringify(join(src, "routes/report.ts"))});
      const { handleCurrent } = await import(${JSON.stringify(join(src, "routes/current.ts"))});
      const { handleTimeline } = await import(${JSON.stringify(join(src, "routes/timeline.ts"))});
      const rep = async (b) => (await handleReport(new Request("http://l/api/report", {
        method: "POST", headers: { authorization: "Bearer tok-u" }, body: JSON.stringify(b),
      }))).json();
      const mail = await rep({ app_id: "Mail", offline: true, timestamp: ${JSON.stringify(iso(4 * 60_000 - 1_000))} });
      const books = await rep({ app_id: "Books", offline: true, timestamp: ${JSON.stringify(iso(60_000))} });
      const cur = await handleCurrent("127.0.0.1").json();
      const day = new Date().toISOString().slice(0, 10);
      const tl = await handleTimeline(new URL("http://l/api/timeline?date=" + day + "&tz=0&device_id=dev-u")).json();
      console.log(JSON.stringify({ mail, books, online: cur.devices[0].is_online,
        segs: tl.segments.map((s) => [s.app_id, s.duration_minutes]) }));
    `);
    const r = Bun.spawnSync(["bun", file], { env, cwd: up });
    rmSync(up, { recursive: true, force: true });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
    expect(out.mail.ignored).toBe(true);
    expect(out.books.offline).toBe(true);
    expect(out.online).toBe(0);
    expect(out.segs).toEqual([["Books", 3]]);
  });

  test("迟到的打开与它的关闭之间夹着很多对应不上的关闭：状态与时间线一致", async () => {
    // Books 2 分钟前打开、1 分钟前关闭；关闭先到，其间还有 25 条对应不上的 Mail 关闭
    expect((await report("an", { app_id: "Books", offline: true, timestamp: iso(60_000) })).json.ignored).toBe(true);
    for (let i = 0; i < 25; i++) {
      await report("an", { app_id: "Mail", offline: true, timestamp: iso(90_000 - i * 1_000) });
    }
    const open = await report("an", { app_id: "Books", timestamp: iso(2 * 60_000) });
    expect(open.json.closed).toBe(true);
    expect((await deviceState("an"))!.is_online).toBe(0);
    const segs = await timeline("an");
    expect(segs.map((s) => [s.app_id, s.duration_minutes, s.ended_at === null])).toEqual([["Books", 1, false]]);
  });

  test("长会话的关闭比下一次打开晚一秒：A 结算到 B 打开的时刻，不按超时封顶", async () => {
    await report("af", { app_id: "Maps", timestamp: iso(0) });
    ageSession("af", 90); // Maps 已经开了 90 分钟（设备也因超时离线）
    const close = await report("af", { app_id: "Maps", offline: true, timestamp: iso(1_000) });
    expect(close.json.closed).toBe(true);
    await report("af", { app_id: "Safari", timestamp: iso(2_000) });
    const state = await deviceState("af");
    expect([state!.app_id, state!.is_online]).toEqual(["Safari", 1]);
    const segs = await timeline("af");
    const maps = segs.find((s) => s.app_id === "Maps")!;
    const safari = segs.find((s) => s.app_id === "Safari")!;
    expect(maps.duration_minutes).toBe(90);
    expect(maps.ended_at).toBe(safari.started_at);
  });
});

describe("同一秒的打开与关闭", () => {
  // 快捷指令时间戳只到秒：点开 App 随即划掉，打开与关闭落在同一秒
  test("先到打开、再到同一秒的关闭：关闭结束这次打开，设备离线", async () => {
    const t = iso(5_000);
    await report("ao", { app_id: "Maps", timestamp: t });
    const close = await report("ao", { app_id: "Maps", offline: true, timestamp: t });
    expect(close.json.offline).toBe(true);
    expect((await deviceState("ao"))!.is_online).toBe(0);
    const segs = await timeline("ao");
    expect(segs.filter((s) => s.ended_at === null)).toEqual([]);
  });

  test("同一秒的关闭先到、打开后到：打开随即视为已结束", async () => {
    const t = iso(5_000);
    expect((await report("ap", { app_id: "Maps", offline: true, timestamp: t })).json.ignored).toBe(true);
    const open = await report("ap", { app_id: "Maps", timestamp: t });
    expect(open.json.closed).toBe(true);
    expect((await deviceState("ap"))!.is_online).toBe(0);
  });

  test("之前那次同应用会话没关，又在同一秒开关一次：关的是同一秒这次", async () => {
    await report("aq", { app_id: "Maps", timestamp: iso(4 * 60_000) });
    const t = iso(5_000);
    await report("aq", { app_id: "Maps", timestamp: t });
    const close = await report("aq", { app_id: "Maps", offline: true, timestamp: t });
    expect(close.json.offline).toBe(true);
    expect((await deviceState("aq"))!.is_online).toBe(0);
    const segs = await timeline("aq");
    expect(segs.filter((s) => s.ended_at === null)).toEqual([]);
  });

  test("切换 App 同一秒（关 A、开 B）不受影响：B 在线，A 结束于 B 打开", async () => {
    await report("ar", { app_id: "Maps", timestamp: iso(2 * 60_000) });
    const t = iso(5_000);
    await report("ar", { app_id: "Safari", timestamp: t });
    const close = await report("ar", { app_id: "Maps", offline: true, timestamp: t });
    expect(close.json.closed).toBe(true);
    const state = await deviceState("ar");
    expect([state!.app_id, state!.is_online]).toEqual(["Safari", 1]);
    const segs = await timeline("ar");
    expect(segs.find((s) => s.app_id === "Maps")!.ended_at).toBe(t);
  });
});

describe("非 iOS 显式关闭", () => {
  test("心跳被 10 秒窗口去重后，显式关闭仍能让设备离线", async () => {
    // 两次上报要落在同一个 10 秒去重窗口里
    if (Date.now() % 10_000 > 7_000) await Bun.sleep(3_100);
    await report("win5", { app_id: "notepad.exe", window_title: "a", timestamp: iso(4_000) });
    await report("win5", { app_id: "notepad.exe", window_title: "a", timestamp: iso(1_000) });
    const rows = dbmod.db
      .query("SELECT COUNT(*) AS n FROM activities WHERE device_id = 'dev-win5'")
      .get() as { n: number };
    expect(rows.n).toBe(1);
    const close = await report("win5", { app_id: "notepad.exe", offline: true });
    expect(close.json.offline).toBe(true);
    expect((await deviceState("win5"))!.is_online).toBe(0);
  });
});

describe("时间线汇总", () => {
  test("summary 按毫秒累加后取整，不逐段四舍五入", async () => {
    // Maps / Safari 交替，每段 40 秒，最后关闭 Maps
    const base = Date.now() - 10 * 60_000;
    const at = (s: number) => new Date(base + s * 1000).toISOString();
    ["Maps", "Safari", "Maps", "Safari", "Maps"].forEach((app, i) => insertEvent("as", app, at(i * 40)));
    insertEvent("as", "__offline__", at(200), "Maps");
    const day = new Date().toISOString().slice(0, 10);
    const res = handleTimeline(new URL(`http://local/api/timeline?date=${day}&tz=0&device_id=dev-as`));
    const body = (await res.json()) as { summary: Record<string, Record<string, number>> };
    // Maps 120 秒 → 2 分钟、Safari 80 秒 → 1 分钟（逐段取整会是 3 和 2）
    expect(body.summary["dev-as"]).toEqual({ Maps: 2, Safari: 1 });
  });
});

describe("关闭后的离线宽限期", () => {
  async function withGrace(seconds: string, fn: () => Promise<void>) {
    process.env.IOS_OFFLINE_GRACE_SECONDS = seconds;
    try {
      await fn();
    } finally {
      process.env.IOS_OFFLINE_GRACE_SECONDS = "0";
    }
  }

  test("关闭后宽限期内仍显示在线，到点后离线", async () => {
    await withGrace("30", async () => {
      await report("at", { app_id: "Maps", timestamp: iso(60_000) });
      const close = await report("at", { app_id: "Maps", offline: true, timestamp: iso(10_000) });
      expect(close.json.offline).toBe(true);
      expect((await deviceState("at"))!.is_online).toBe(1);
      // 时间线不受影响：这一段在关闭时刻就结束了
      expect((await timeline("at")).filter((s) => s.ended_at === null)).toEqual([]);
      // 把计划离线时间挪到过去：读接口立即判离线，定时任务也会落库
      dbmod.db.run(`UPDATE device_states SET offline_after = ? WHERE device_id = 'dev-at'`, [iso(1_000)]);
      expect((await deviceState("at"))!.is_online).toBe(0);
      dbmod.markOfflineDevices.run(60);
      const row = dbmod.getDeviceState.get("dev-at") as { is_online: number };
      expect(row.is_online).toBe(0);
    });
  });

  test("宽限期内打开别的 App：一直在线，不会到点离线", async () => {
    await withGrace("30", async () => {
      await report("au", { app_id: "Maps", timestamp: iso(60_000) });
      await report("au", { app_id: "Maps", offline: true, timestamp: iso(10_000) });
      await report("au", { app_id: "Safari", timestamp: iso(5_000) });
      const row = dbmod.getDeviceState.get("dev-au") as { offline_after: string; is_online: number };
      expect([row.offline_after, row.is_online]).toEqual(["", 1]);
    });
  });

  test("关闭事件本身已超过宽限期（迟到）：立即离线", async () => {
    await withGrace("30", async () => {
      await report("av", { app_id: "Maps", timestamp: iso(2 * 60_000) });
      await report("av", { app_id: "Maps", offline: true, timestamp: iso(60_000) });
      expect((await deviceState("av"))!.is_online).toBe(0);
    });
  });

  test("* 先到、更早的打开后到：同样立即离线，不套宽限期", async () => {
    await withGrace("30", async () => {
      expect((await report("ax", { app_id: "*", offline: true, timestamp: iso(1_000) })).json.ignored).toBe(true);
      const open = await report("ax", { app_id: "Maps", timestamp: iso(10_000) });
      expect(open.json.closed).toBe(true);
      expect((await deviceState("ax"))!.is_online).toBe(0);
    });
  });

  test("空闲超时落在宽限期内：定时任务不提前判离线，宽限期内打开别的 App 一直在线", async () => {
    await withGrace("30", async () => {
      await report("ay", { app_id: "Maps", timestamp: iso(60_000) });
      await report("ay", { app_id: "Maps", offline: true, timestamp: iso(5_000) });
      // 打开时刻的 last_seen_at 已超过 IOS_IDLE_MINUTES（测试里为 30 分钟）
      dbmod.db.run(`UPDATE device_states SET last_seen_at = ? WHERE device_id = 'dev-ay'`, [iso(31 * 60_000)]);
      dbmod.markOfflineDevices.run(30);
      expect((dbmod.getDeviceState.get("dev-ay") as { is_online: number }).is_online).toBe(1);
      await report("ay", { app_id: "Safari", timestamp: iso(1_000) });
      const row = dbmod.getDeviceState.get("dev-ay") as { is_online: number; app_id: string };
      expect([row.app_id, row.is_online]).toEqual(["Safari", 1]);
    });
  });

  // 打开 Maps（60 秒前）→ 关闭 Maps（5 秒前，仍在宽限期内）→ 睡眠 *（1 秒前）
  // 六种送达顺序：设备都应立即离线；时间线里 Maps 都结束于普通关闭的时刻。
  const ORDERS: Array<Array<"open" | "close" | "sleep">> = [
    ["open", "close", "sleep"],
    ["open", "sleep", "close"],
    ["close", "open", "sleep"],
    ["close", "sleep", "open"],
    ["sleep", "open", "close"],
    ["sleep", "close", "open"],
  ];
  ORDERS.forEach((order, i) => {
    test(`打开 / 关闭 / 睡眠按「${order.join(" → ")}」送达：立即离线，时间线结束于关闭`, async () => {
      await withGrace("30", async () => {
        const dev = `p${i + 1}`;
        const openAt = iso(60_000);
        const closeAt = iso(5_000);
        const sleepAt = iso(1_000);
        const bodies = {
          open: { app_id: "Maps", timestamp: openAt },
          close: { app_id: "Maps", offline: true, timestamp: closeAt },
          sleep: { app_id: "*", offline: true, timestamp: sleepAt },
        };
        for (const kind of order) await report(dev, bodies[kind]);
        expect((await deviceState(dev))!.is_online).toBe(0);
        const maps = (await timeline(dev)).find((s) => s.app_id === "Maps")!;
        expect(maps.ended_at).toBe(closeAt);
      });
    });
  });

  test("无条件离线 * 不等宽限期", async () => {
    await withGrace("30", async () => {
      await report("aw", { app_id: "Maps", timestamp: iso(60_000) });
      await report("aw", { app_id: "*", offline: true, timestamp: iso(1_000) });
      expect((await deviceState("aw"))!.is_online).toBe(0);
    });
  });
});
