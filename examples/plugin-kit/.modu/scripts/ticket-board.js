/**
 * 物料面插件（UI 脚本，surface 缺省 "ui"）：工单看板卡片组件。
 * hub 侧按脚本名加载这份组件源码；启用清单只管 server 脚本，不管 UI——这是两条加载面。
 */
export const pluginApi = 1;

export function boardLayout(rows) {
  return rows
    .map((row) => ({ title: row.title, route: row.route ?? "未路由", priority: row.priority ?? "-" }))
    .sort((a, b) => String(a.priority).localeCompare(String(b.priority)));
}

export default function TicketBoard(props) {
  const cards = boardLayout(props?.rows ?? []);
  return cards.map((card) => `${card.priority} ${card.title} → ${card.route}`);
}
