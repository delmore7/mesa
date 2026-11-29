/**
 * 流程节点插件（server 面，SlotHandler）：工单路由决策。
 * 真实业务：金额 ≥ 10000 或紧急 → 走 manager 路由 + P1；其余走 ops 路由 + P3。
 * 只读 ctx.input，不碰 ctx.db（能力声明因此只有 ticket-enrich 用 db）。
 */
export const surface = "server";
export const pluginApi = 1;

export default async (ctx) => {
  const amount = Number(ctx.input?.amount ?? 0);
  const urgency = String(ctx.input?.urgency ?? "");
  const urgent = urgency === "urgent" || amount >= 10000;
  return {
    patch: {
      derived: {
        route: urgent ? "manager" : "ops",
        priority: urgent ? "P1" : "P3",
      },
    },
  };
};
