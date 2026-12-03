// 访客 IP 解析（只用于在线人数统计）。
//
// 以前无条件信任 X-Real-IP / CF-Connecting-IP：任何人直连或经过不会覆盖这些头的
// 反代（Caddy 默认就不覆盖 X-Real-IP）时都能随便填值，把在线人数刷上去。
//
// 现在的规则：
//   1. 设置了 TRUSTED_IP_HEADER（如 cf-connecting-ip）→ 只用该头（部署者自己保证可信）；
//   2. 直连对端是公网地址 → 不是经过反代来的，直接用对端地址，忽略所有转发头；
//   3. 对端是本机 / 内网（反代、Docker 网桥）→ 取 X-Forwarded-For 的最右一项
//      （由最近一跳反代追加，客户端伪造不了），没有再退回 X-Real-IP。

const TRUSTED_IP_HEADER = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase() || "";

function isPrivateOrLoopback(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/i, "").toLowerCase();
  if (addr === "::1" || addr === "localhost") return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(addr) || addr.startsWith("fe80:")) return true;
  const m = addr.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) // CGNAT / Tailscale
  );
}

export function resolveClientIp(headers: Headers, peerAddress: string): string {
  if (TRUSTED_IP_HEADER) {
    const v = headers.get(TRUSTED_IP_HEADER)?.split(",")[0]?.trim();
    return v || peerAddress;
  }

  if (!peerAddress || !isPrivateOrLoopback(peerAddress)) {
    return peerAddress;
  }

  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return headers.get("x-real-ip")?.trim() || peerAddress;
}
