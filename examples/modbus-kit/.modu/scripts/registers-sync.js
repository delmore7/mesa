/**
 * 逻辑面插件（server 面，afterCommit）：从网关读寄存器 → ctx.db 写快照表。
 * 能力面在网关进程（T2），本脚本只做"取数 + 派生落库"——capabilities 声明 db。
 */
export const surface = "server";
export const pluginApi = 1;

export default async (ctx) => {
  const base = process.env.MODBUS_GATEWAY_URL ?? "http://127.0.0.1:8610";
  const response = await fetch(`${base}/registers?limit=100`);
  if (!response.ok) throw new Error(`网关读取失败：HTTP ${response.status}`);
  const rows = await response.json();
  for (const row of rows) {
    await ctx.db.query(
      "insert into modu_app.register_snapshots (addr, value, unit) values ($1, $2, $3)",
      [Number(row.addr), Number(row.value), String(row.unit ?? "")],
    );
  }
  return { patch: { derived: { read: rows.length } } };
};
