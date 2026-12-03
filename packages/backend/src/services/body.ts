/** JSON 请求体必须是普通对象；null / 数组 / 原始值一律视为格式错误（400 而非 500）。 */
export function isJsonObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function invalidBody(): Response {
  return Response.json({ error: "JSON body must be an object" }, { status: 400 });
}
