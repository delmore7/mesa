/**
 * 数据源面插件（server 面，SlotHandler，afterCommit）：工单 SLA 派生。
 * 用 ctx.db 写派生表 modu_app.ticket_sla（SLA 时长由紧急度推导）——派生逻辑住在项目脚本，
 * 而不是平台代码里（铁律 5）。因此启用清单声明能力 "db"（声明 ↔ 源码对账）。
 */
export const surface = "server";
export const pluginApi = 1;

export default async (ctx) => {
  const amount = Number(ctx.input?.amount ?? 0);
  const urgent = String(ctx.input?.urgency ?? "") === "urgent" || amount >= 10000;
  const slaHours = urgent ? 4 : 48;
  await ctx.db.query(
    "insert into modu_app.ticket_sla (ticket_title, sla_hours, computed_by) values ($1, $2, $3)",
    [String(ctx.input?.title ?? ""), slaHours, "ticket-enrich"],
  );
  return {};
};
