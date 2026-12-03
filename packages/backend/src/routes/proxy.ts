// 多面板（聚合好友仪表盘）的需求与思路来自 @nmb1337 的 PR #37，特此致谢。
// 实现上改为 EXTERNAL_DASHBOARDS 环境变量静态配置 + 只读白名单代理：
// 不落库、不暴露管理接口、不开新端口（也回应了 issue #39 中对暴露
// 管理后台的安全顾虑）。
import { getSiteConfig } from "../services/site-config";

type ProxyEndpoint = "current" | "timeline" | "health-data" | "config";

const ALLOWED_ENDPOINTS = new Set<ProxyEndpoint>([
  "current",
  "timeline",
  "health-data",
  "config",
]);

const ALLOWED_QUERY_KEYS: Record<ProxyEndpoint, string[]> = {
  current: [],
  config: [],
  timeline: ["date", "tz"],
  "health-data": ["date", "tz", "device_id"],
};

const MAX_UPSTREAM_BYTES = 1_048_576;

/**
 * 边读边计数，超过上限立即中止。先读完再判断大小会让恶意/故障上游
 * 把容器内存（compose 默认 128m）撑爆。超限返回 null。
 */
async function readLimited(res: Response, limit: number): Promise<ArrayBuffer | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return new ArrayBuffer(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

function getDashboardUrl(dashboardId: string): string | null {
  const dashboards = getSiteConfig().dashboards;
  const match = dashboards.find((dashboard) => dashboard.id === dashboardId);
  return match?.url ?? null;
}

function buildTargetUrl(baseUrl: string, endpoint: ProxyEndpoint, requestUrl: URL): string {
  const target = new URL(`/api/${endpoint}`, baseUrl);
  for (const key of ALLOWED_QUERY_KEYS[endpoint]) {
    const value = requestUrl.searchParams.get(key);
    if (value) target.searchParams.set(key, value);
  }
  return target.toString();
}

export async function handleProxy(url: URL): Promise<Response> {
  const dashboardId = url.searchParams.get("dashboard_id")?.trim() || "";
  const endpointRaw = url.searchParams.get("endpoint")?.trim() || "";

  if (!dashboardId || !endpointRaw) {
    return Response.json({ error: "Missing dashboard_id or endpoint" }, { status: 400 });
  }

  if (!ALLOWED_ENDPOINTS.has(endpointRaw as ProxyEndpoint)) {
    return Response.json({ error: "Unsupported endpoint" }, { status: 400 });
  }

  const endpoint = endpointRaw as ProxyEndpoint;
  const baseUrl = getDashboardUrl(dashboardId);
  if (!baseUrl) {
    return Response.json({ error: "Unknown dashboard" }, { status: 404 });
  }

  const targetUrl = buildTargetUrl(baseUrl, endpoint, url);

  try {
    const upstream = await fetch(targetUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(6000),
      // 不跟随重定向：上游（好友面板，不受本机控制）一个 302 就能把请求
      // 引向内网地址（NAS 管理页、路由器等），再把内容原样转发给访客。
      redirect: "manual",
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      return Response.json({ error: "Upstream redirect not allowed" }, { status: 502 });
    }

    const body = await readLimited(upstream, MAX_UPSTREAM_BYTES);
    if (!body) {
      return Response.json({ error: "Response too large" }, { status: 502 });
    }

    const headers = new Headers();
    headers.set(
      "Content-Type",
      upstream.headers.get("content-type") || "application/json; charset=utf-8",
    );
    headers.set("Cache-Control", "no-store");

    return new Response(body, {
      status: upstream.status,
      headers,
    });
  } catch {
    return Response.json({ error: "Upstream unavailable" }, { status: 502 });
  }
}
