#!/usr/bin/env node
/**
 * mock Modbus 网关（S4 示例）：替身一个真正的 Modbus TCP/RTU 桥接进程。
 *
 * 说话的是「服务端数据代理的上游协议」——PostgREST 只读子集：
 *   GET /registers?select=...&order=...&limit=...&offset=...&<col>=eq.<v>
 *   列表响应裸数组；`Prefer: count=exact` 时带 `Content-Range: 0-2/3`。
 * 真网关把寄存器解码成这些行即可，平台侧零改动。
 *
 * 端口：MODBUS_GATEWAY_PORT（缺省 8610）。
 * 数据：内存寄存器表（addr/value/unit）——一个真网关会把 Modbus 响应帧映射成同样的行。
 */
import { createServer } from "node:http";

const PORT = Number(process.env.MODBUS_GATEWAY_PORT ?? 8610);
const REGISTERS = [
  { addr: 100, value: 42, unit: "kWh" },
  { addr: 101, value: 17, unit: "V" },
  { addr: 102, value: 230, unit: "V" },
];

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  };
  if (req.method !== "GET") return send(405, { message: "read-only gateway" });
  if (url.pathname !== "/registers") return send(404, { message: `unknown resource: ${url.pathname}` });
  let rows = REGISTERS.slice();
  for (const [key, raw] of url.searchParams.entries()) {
    if (key.startsWith("_") || key === "select" || key === "order" || key === "limit" || key === "offset") continue;
    const match = /^eq\.(.*)$/.exec(raw);
    if (match) rows = rows.filter((row) => String(row[key] ?? "") === match[1]);
  }
  const order = url.searchParams.get("order");
  if (order) {
    const [column, dir] = order.split(".");
    rows.sort((a, b) => (a[column] > b[column] ? 1 : -1) * (dir === "desc" ? -1 : 1));
  }
  const total = rows.length;
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 100);
  rows = rows.slice(offset, offset + limit);
  const headers = {};
  if ((req.headers.prefer ?? "").includes("count=exact")) {
    headers["content-range"] = `0-${Math.max(rows.length - 1, 0)}/${total}`;
  }
  send(200, rows, headers);
});
server.listen(PORT, "127.0.0.1", () => console.log(`[modbus-gateway] listening on ${PORT}`));
