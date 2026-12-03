import { describe, expect, test } from "bun:test";
import { resolveClientIp } from "./client-ip";

const h = (o: Record<string, string>) => new Headers(o);

describe("resolveClientIp", () => {
  test("公网直连忽略所有转发头", () => {
    expect(resolveClientIp(h({ "x-real-ip": "1.2.3.4", "x-forwarded-for": "5.6.7.8" }), "203.0.113.9"))
      .toBe("203.0.113.9");
  });

  test("经内网反代时取 X-Forwarded-For 最右一项（客户端伪造的前缀无效）", () => {
    expect(resolveClientIp(h({ "x-forwarded-for": "6.6.6.6, 198.51.100.7", "x-real-ip": "6.6.6.6" }), "172.20.0.1"))
      .toBe("198.51.100.7");
  });

  test("经内网反代且只有 X-Real-IP 时使用它（nginx 示例配置）", () => {
    expect(resolveClientIp(h({ "x-real-ip": "198.51.100.7" }), "::ffff:127.0.0.1")).toBe("198.51.100.7");
  });

  test("没有任何转发头时用对端地址", () => {
    expect(resolveClientIp(h({}), "192.168.1.10")).toBe("192.168.1.10");
  });
});
