/**
 * 骨架库与项目库的**最小执行器接口**（纯类型，零依赖）。
 *
 * 这里原本是 `db.ts`：一个用 PGlite 打开 `idb://modu-system-<appId>` 的浏览器开库实现。
 * N 卡 R2-A 之后它被删掉了，原因是那条通道本身就是数据损坏的一条路径：
 *
 *  - 同一浏览器开两个标签页 = 两个 PGlite 实例写同一个 IndexedDB 库（全仓没有
 *    `BroadcastChannel` / `navigator.locks` 做互斥）；
 *  - 换个浏览器就是空库，「一个项目一份账号」在浏览器里根本不成立；
 *  - 口令摘要落进 IndexedDB，与 `studio-scope.md` §1b「凭据不进项目目录」相邻的那条
 *    纪律（凭据只落受控存储）也只靠自觉。
 *
 * 现在数据只有两个执行者：服务端 `SqlDatabase`（生产）与测试里显式创建的 PGlite
 * `memory://` 实例（契约测试）。两者都实现下面这两个方法，仓储层因此不认识任何驱动。
 *
 * 为什么连类型也要独立成文件：`models/db.ts` 与 `models/seed.ts` 只想要这个形状，
 * 不想因此 import 系统骨架的仓储层（那会把 service 的依赖一起拉进模型层）。
 */
export interface SystemDatabase {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: SystemDatabase) => Promise<T>): Promise<T>;
}
