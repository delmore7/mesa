/**
 * IAM 授权文件（`.modu/iam.json`）读取的**唯一实现**（AGENTS.md v2.11 ②：授权与配置热生效）。
 *
 * 为什么必须只有一个实现：运行时曾有三处各读各的 iam.json——
 *   ① 授权判定（auth.ts：casbin 策略 + ACL/字段/数据范围）在**装配时读一次**；
 *   ② 登录身份（CommandService.login）在**启动时再读一次**；
 *   ③ 超管判定（main.ts superAdminProbe）**每请求现读**。
 * 两处以上实现必然分叉，分叉的症状正是 v2.11 ② 要拦的旧问题：「改了 iam.json，
 * 登录还按旧授权发 token、权限判定还走启动快照」。现在三处共用这一个加载器。
 *
 * 语义（诚实声明）：
 *  - **懒读 + (mtimeMs,size) 指纹缓存**：`current()` 至多一次 statSync；指纹没变直接
 *    返回缓存，变了才读盘解析。指纹形态与 `apps.ts` 的 manifestFingerprint 一致
 *    （「同 mtime 同 size 但内容变了」理论上存在——与清单监视同一取舍，靠重新保存即可触发）。
 *  - **文件可出现也可消失**：没有文件 → `state=null`（授权器回落过渡语义、strict=false，
 *    与启动时没有该文件的行为一致）；文件被删除 → 同样回到 null（授权随文件一起撤下）。
 *  - **解析失败分两个阶段**：
 *    - 启动首读失败 → **抛出**。启动时的授权必须「让人看见」（坏文件绝不静默降级），
 *      与改造前 auth.ts/logicService.ts 的启动语义一致。
 *    - 运行期某一次写入把文件写坏 → **保留 last-good**（继续按上一次成功的授权判定）
 *      + 一行醒目告警（同一个坏指纹只警告一次）。一次坏写入不该打死正在服务的进程，
 *      但快照带 `stale:true` 与 problem，`describe()`/日志如实交代「在用旧授权」。
 *    - 启动时文件本不存在、运行期新写入的文件是坏的 → 没有 last-good 可用：
 *      按「没有文件」处理（state=null，过渡语义）+ 同样醒目警告——不会静默。
 *  - **超管判定复用 `iamWrite.isSuperAdmin`**（username 或 id 命中都算）：管理端点与
 *    CLI 对「谁是超管」的理解必须同一条，这里只是把数据源换成本加载器的快照。
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { IamState } from "@modu/core/iam/model.ts";
import type { IamAuthFile } from "@modu/core/iam/projectFile.ts";
import { isSuperAdmin as superAdminOf } from "./iamWrite.ts";

/** IAM 文件可选扩展（server-runtime.md §2）：资源 ACL 与字段权限 */
export interface IamAuthFileExtended extends IamAuthFile {
  resourceAcl?: Array<{ resource: string; subject: string; effect: "allow" | "deny"; recordId?: string }>;
  fieldPolicies?: Array<{ resource: string; subject: string; field: string; policy: "read" | "write" | "hidden" | "mask"; mask?: { keepPrefix?: number; keepSuffix?: number; char?: string; preset?: "phone" | "amount" | "email" } }>;
}

export interface IamFileSnapshot {
  /** 文件是否存在 */
  exists: boolean;
  /** `${mtimeMs}:${size}`；文件不存在时为 null */
  fingerprint: string | null;
  /** 解析后的原始文件（含 ACL/字段策略）；解析失败时为**最后一次成功**的数据（last-good） */
  extended: IamAuthFileExtended | null;
  /** 核心授权投影（IamState）；没有文件或从未成功解析过时为 null */
  state: IamState | null;
  /** true = 当前文件读不出来，本快照是 last-good 旧数据（或按「没有可用授权」处理） */
  stale: boolean;
  /** 最近一次解析失败说明（stale 时必有） */
  problem?: string;
}

export interface IamFileLoader {
  /** 授权文件路径（无项目目录时 undefined；诊断用） */
  readonly file: string | undefined;
  /**
   * 数据源标识（db 模式为 `db:<dataDir 或 dsnRef 名>`；file 模式不设）。
   * `describe().source` 与启动日志用它交代「此刻的授权到底从哪来」。
   */
  readonly source?: string;
  /** 当前快照：懒读 + 指纹缓存；启动首读坏文件时抛（见文件头） */
  current(): IamFileSnapshot;
  /** 超管判定（iamWrite 语义：username 或 id 命中都算；数据来自 current() 快照） */
  isSuperAdmin(actor: string | undefined): boolean;
  /**
   * 写透失效（db 模式）：同进程写完立即重读快照，让下一次判定按新授权。
   * file 模式的加载器不提供它（文件指纹本就是即时生效）。
   */
  invalidate?(): Promise<void>;
  /** 停掉后台刷新（db 模式的轮询定时器）；file 模式无需实现 */
  close?(): void;
}

/** 文件大小上限：IAM 是配置不是数据（与 iamWrite 的 2MB 门槛同口径） */
const MAX_BYTES = 2 * 1024 * 1024;

const ABSENT: IamFileSnapshot = { exists: false, fingerprint: null, extended: null, state: null, stale: false };

/** 结构最低要求：五个必需数组在场（更细的引用校验是**写路径**的职责，见 iamWrite.validateIamAuth） */
export function structuralProblem(raw: Record<string, unknown>): string | undefined {
  for (const key of ["users", "roles", "userRoles", "orgs", "rolePermissions"]) {
    if (!Array.isArray(raw[key])) return `缺少 ${key} 数组（或不是数组）`;
  }
  return undefined;
}

export function toState(extended: IamAuthFileExtended): IamState {
  // IamAuthFile 即 IamState 去掉口令/会话的形态；凭据与 session 不在服务端（studio-scope §1b）
  return {
    version: 1,
    users: extended.users,
    roles: extended.roles,
    userRoles: extended.userRoles,
    orgs: extended.orgs,
    rolePermissions: extended.rolePermissions,
  } as unknown as IamState;
}

export function createIamFileLoader(projectDir?: string, log?: (message: string) => void): IamFileLoader {
  const file = projectDir ? path.join(projectDir, ".modu", "iam.json") : undefined;
  let cached: IamFileSnapshot | null = null;
  let booted = false;
  // 同一个坏指纹只警告一次；指纹变了（重新保存/修好）才再次出声
  let warnedFingerprint: string | null | undefined;

  const warn = (message: string): void => {
    if (log) log(message);
    else console.warn(`[modu-server] ${message}`);
  };

  const readFresh = (): IamFileSnapshot => {
    if (!file) return ABSENT;
    // 一次 stat 定指纹：`existsSync` + `statSync` 是两次系统调用，而这个函数在字段裁剪的
    // 逐行逐列循环里被调用（见 auth.ts 的 memo），多出来的一次会把读代价翻倍。
    // stat 失败（含 ENOENT）与「没有文件」同口径处理：授权随文件一起撤下，稍后出现照常热读。
    let stat: ReturnType<typeof statSync> | null = null;
    try {
      stat = statSync(file);
    } catch {
      stat = null;
    }
    if (!stat) return ABSENT;
    const fingerprint = `${stat.mtimeMs}:${stat.size}`;
    if (cached && cached.exists && cached.fingerprint === fingerprint) return cached;
    let parsed: IamAuthFileExtended;
    let problem: string | undefined;
    try {
      if (stat.size > MAX_BYTES) throw new Error(`文件过大（>${MAX_BYTES} 字节）`);
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      problem = structuralProblem(raw);
      if (problem) throw new Error(problem);
      parsed = raw as unknown as IamAuthFileExtended;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!booted) {
        // 启动首读（含「装配时第一次 current()」）：坏文件必须让人看见，抛出而不是降级
        throw new Error(`IAM 授权文件无法解析：${file} —— ${message}（坏文件必须让人看见，绝不静默降级）`);
      }
      if (warnedFingerprint !== fingerprint) {
        warnedFingerprint = fingerprint;
        warn(
          `⚠ IAM 授权文件解析失败（${file}）：${message} —— ` +
            (cached?.state ? "继续使用最后一次成功加载的授权数据（快照 stale），请尽快修好文件" : "当前没有可用的成功快照，按「未提供 IAM」过渡语义处理，请尽快修好文件"),
        );
      }
      // last-good 保留：继续用上一次成功解析的数据，而不是把运行中的授权判定打挂
      return { exists: true, fingerprint, extended: cached?.extended ?? null, state: cached?.state ?? null, stale: true, problem: message };
    }
    booted = true;
    warnedFingerprint = null;
    const snapshot: IamFileSnapshot = {
      exists: true,
      fingerprint,
      extended: parsed,
      state: toState(parsed),
      stale: false,
    };
    cached = snapshot;
    return snapshot;
  };

  return {
    file,
    current(): IamFileSnapshot {
      const snap = readFresh();
      if (!snap.exists) booted = true; // 「没有文件」也是一种成功的读取结果（文件稍后出现时照常热读）
      return snap;
    },
    isSuperAdmin(actor): boolean {
      const snap = readFresh();
      return snap.extended ? superAdminOf(snap.extended as never, actor) : false;
    },
  };
}
