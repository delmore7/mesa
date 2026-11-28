/**
 * 应用级 DSN 派生与自检（N 卡 R1）。
 *
 * 单独成模块的理由：这是**纯函数**，不该为了测它而拉起整个 `apps.ts`
 * （后者间接 import `@modu/native`，缺原生绑定时连测试都跑不起来）。
 *
 * 为什么必须按应用派生：`modu_cmd_entity` 的主键是 `(resource, id)`，**没有 app 维度**，
 * 而 `resource` 是裸表名；`modu_audit_log` 也没有 app 列。两个应用共用一个库，
 * 撞上同名 resource 就静默互相覆盖——不报错，只是数据对不上。
 *
 * 所以多应用下「一个裸 DSN」不是配置风格问题，是**数据正确性**问题：
 * 要么用模板按应用派生库名，要么拒绝启动。
 */
export interface DsnAppRef {
  id: string;
}

/** 该应用的 DSN：模板（含 `{app}`）优先，其次是裸 DSN；都没有 = 走 PGlite */
export function dsnForApp(appId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const template = env.MODU_PG_DSN_TEMPLATE?.trim();
  if (template) return template.split("{app}").join(appId);
  const bare = env.MODU_PG_DSN?.trim();
  return bare || undefined;
}

/**
 * 「这个 DSN 指向哪个库」的身份。
 *
 * 不能直接比连接串：`postgres://h/modu?application_name=a` 与 `...?application_name=b`
 * 是两个字符串、却是**同一个库**。用户/密码/参数都剥掉，只留 host + 库名。
 * 解析失败（socket 写法等）就退回原串——宁可漏判也不误判成「不同库」。
 */
function databaseIdentity(dsn: string): string {
  try {
    const url = new URL(dsn);
    return `${url.host}${url.pathname}`;
  } catch {
    return dsn;
  }
}

/**
 * DSN 配置自检（启动前）。返回空数组 = 可以启动。
 *
 * 三条规则：
 *  1. 模板必须含 `{app}`，否则等于一个裸 DSN 被 N 个应用共用；
 *  2. 多应用 + 裸 `MODU_PG_DSN` + 无模板 → 拒绝（点名缺哪个变量、怎么改）；
 *  3. 模板展开后必须落在**不同的库**（`{app}` 写在 query 参数里也会撞）。
 */
export function dsnProblems(apps: readonly DsnAppRef[], env: NodeJS.ProcessEnv = process.env): string[] {
  const bare = env.MODU_PG_DSN?.trim();
  const template = env.MODU_PG_DSN_TEMPLATE?.trim();
  const problems: string[] = [];

  if (template && !template.includes("{app}")) {
    problems.push(
      "MODU_PG_DSN_TEMPLATE 必须包含 {app} 占位符（例如 postgres://user:pass@host:5432/modu_{app}）；" +
        "否则所有应用仍落进同一个库",
    );
    return problems;
  }

  if (apps.length > 1 && bare && !template) {
    problems.push(
      `多应用（${apps.length} 个）只配了裸 MODU_PG_DSN：所有应用会共用同一个库，` +
        "而 modu_cmd_entity 主键是 (resource,id)、没有 app 维度 → 跨应用串号。\n" +
        "    改用 MODU_PG_DSN_TEMPLATE 并按应用派生库名，例如：\n" +
        "      MODU_PG_DSN_TEMPLATE='postgres://user:pass@host:5432/modu_{app}'",
    );
    return problems;
  }

  if (template) {
    const seen = new Map<string, string>();
    for (const entry of apps) {
      const dsn = dsnForApp(entry.id, env);
      if (!dsn) continue;
      const identity = databaseIdentity(dsn);
      const owner = seen.get(identity);
      if (owner) {
        problems.push(
          `应用 ${owner} 与 ${entry.id} 展开出同一个库（${identity}）：{app} 不在库名段，仍然共库`,
        );
      } else {
        seen.set(identity, entry.id);
      }
    }
  }

  return problems;
}
