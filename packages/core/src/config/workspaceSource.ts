/**
 * 项目文件配置源：把 ConfigSource 落到 `<项目>/.modu/` 目录（docs/requirements/studio-scope.md §2/§7.5）。
 *
 * 设计要点：
 * 1. **store 层零改动**：沿用 `MemoryConfigSource` 的模式（内存同步读 + 异步落盘），
 *    只是把 persist 钩子换成「写项目文件」。
 * 2. **pages 特殊映射**：`read("pages")` 要返回数组，而项目里是 `specs/<id>.json` 每页一文件
 *    —— 读时聚合成数组，写时按 id diff（新增/更新/删除各落一文件）。这样 specStore 零改动，
 *    git diff 也友好（改一页只动一个文件）。
 * 3. **iam 拆分（studio-scope.md §1b 凭据模型）**：授权数据落 `.modu/iam.json`（无凭据），
 *    口令摘要与会话委托给本地源的两个键（`iam-credentials` / `iam-session`），绝不进项目目录。
 *    拆分/合并纯函数在 `iam/projectFile.ts`，iamStore 业务逻辑零改动。
 * 4. 启动水合是 async：`initConfig()` 之前必须 `await loadFromProject()`。
 *
 * 2026-10-31 修复：FILE_NAMES 此前漏了 models 与 logic 四键（rules/machines/commands/integrations）
 * ——写通道（通用 persist）一直通着，断的是读回：loadFromProject 不加载 → store 水合读到
 * undefined → 声明/规则成了「死文件」。这曾直接卡死 pglite 在项目模式的真实持久写入。
 */
import type { ConfigName } from "./keys.ts";
import type { ConfigSource, ConfigSourceKind } from "./configSource.ts";
import type { WorkspacePort, WorkspaceProject } from "../workspace/types.ts";
import type { IamAuthFile, IamCredentials } from "../iam/projectFile.ts";
import type { IamSession, IamState } from "../iam/model.ts";
import { mergeIamState, sanitizeIamAuth, splitIamState } from "../iam/projectFile.ts";

/** 项目里以单文件存的配置（pages 以外的都走这里） */
const FILE_NAMES: ConfigName[] = [
  "menus",
  "datasources",
  "resources",
  "schemas",
  "system",
  // 项目模型 DSL（project-model-and-programmability.md §6）：.modu/models.json。
  // 2026-10-31 修复：此前缺这一项导致「写了 models.json 却永远读不回」——modelStore.hydrate()
  // 读到 undefined，项目模式下模型声明成了死文件，pglite introspect 随之为空（无表可写）。
  "models",
  // L2 业务逻辑四键（business-logic.md §4）：.modu/{rules,machines,commands,integrations}.json。
  // 同日修复：logicStore 的 hydrate 此前也依赖这条读通道，缺了 → 提案测试完整性校验
  // 在项目模式下拿不到 bundle，引用项目规则的用例被误报「不存在」。
  "rules",
  "machines",
  "commands",
  "integrations",
  // 主题（theming.md）：.modu/theme.json —— 界面风格/品牌位/配色随项目走、发布内联
  "theme",
];

/**
 * 不进项目文件的配置，改为**委托给本地源**：
 *  - rbac：含「当前身份/会话」，属于运行态，跨设备无意义
 *  - ai：会话记录属运行态（供应商配置可后续单独入文件，但会话不入）
 *  - iam 不在此列：授权数据走 `.modu/iam.json`，口令/会话走下面的本地键（§1b 凭据模型）
 */
const LOCAL_ONLY: ConfigName[] = ["rbac", "ai"];

/** 项目模式下 IAM 的本机态键（口令摘要 / 会话） */
const IAM_LOCAL_KEYS: { credentials: ConfigName; session: ConfigName } = {
  credentials: "iam-credentials",
  session: "iam-session",
};

/** pages 在项目里的目录 */
const SPECS_DIR = ".modu/specs";

interface SpecLike {
  id: string;
}

/** 加载时发现的问题（坏文件/包装层/非法 spec）—— 页面要显示出来，不能静默丢 */
export interface WorkspaceLoadIssue {
  file: string;
  reason: string;
  /** 可操作的修复提示 */
  hint?: string;
}

function fileOf(name: ConfigName): string {
  return `.modu/${name}.json`;
}

/**
 * 把 `specs/*.json` 聚合成 pages 数组。
 * 坏文件（JSON 解析失败 / 无 id）跳过，不阻塞其它页面 —— 与 specStore 的容错一致。
 */
/**
 * 把 `specs/*.json` 聚合成 pages 数组，并**收集问题**。
 *
 * 为什么要有 issues：早期坏文件被静默跳过，用户只看到「页面没出现」却不知道为什么
 * （典型：把 MCP 的 proposal 文件直接拷进 specs/ —— 它外面包了一层 {id,spec}，
 * 结构不合法被判非法，于是整页消失且零提示）。这类失败必须说出来。
 */
export function aggregateSpecs(files: Array<{ path: string; text: string }>): SpecLike[] {
  return collectSpecs(files).specs;
}

export function collectSpecs(files: Array<{ path: string; text: string }>): {
  specs: SpecLike[];
  issues: WorkspaceLoadIssue[];
} {
  const out: SpecLike[] = [];
  const issues: WorkspaceLoadIssue[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(file.text) as Record<string, unknown>;
    } catch (error) {
      issues.push({
        file: file.path,
        reason: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
        hint: "检查文件是否是合法 JSON（常见：少逗号、多了注释）",
      });
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      issues.push({ file: file.path, reason: "内容不是对象" });
      continue;
    }
    // 提案包装层：{ id, submittedAt, note, spec } —— 最容易踩的坑
    if ("spec" in parsed && !("version" in parsed)) {
      issues.push({
        file: file.path,
        reason: "这是 MCP 的提案文件（外层包了 { id, spec }），不是页面 spec",
        hint: "把里面的 spec 字段内容存成 <页面id>.json（去掉外层包装）",
      });
      continue;
    }
    if (typeof parsed.version !== "number" || typeof parsed.id !== "string" || !parsed.id) {
      issues.push({
        file: file.path,
        reason: "缺少 PageSpec v2 必需字段（version / id / root / elements）",
        hint: "用 modu check <文件> 定位具体问题",
      });
      continue;
    }
    const id = parsed.id;
    if (seen.has(id)) {
      issues.push({ file: file.path, reason: `页面 id "${id}" 重复（另一个文件已占用）` });
      continue;
    }
    seen.add(id);
    out.push(parsed as unknown as SpecLike);
  }
  return { specs: out.sort((a, b) => a.id.localeCompare(b.id)), issues };
}

/** 按 id diff 出要写/删的文件（纯函数，便于 verify:workspace 断言） */
export function diffSpecFiles(
  next: SpecLike[],
  existingIds: string[],
): { write: SpecLike[]; remove: string[] } {
  const nextIds = new Set(next.map((spec) => spec.id));
  return {
    write: next,
    remove: existingIds.filter((id) => !nextIds.has(id)),
  };
}

export class WorkspaceConfigSource implements ConfigSource {
  readonly kind: ConfigSourceKind = "workspace";
  readonly appId: string;
  private cache = new Map<string, unknown>();
  private project: WorkspaceProject;
  private port: WorkspacePort;
  /** 已存在的 spec id（用于 diff 出删除项） */
  private specIds: string[] = [];
  /** 加载时发现的问题（页面要提示，不能静默） */
  private issues: WorkspaceLoadIssue[] = [];
  /** 写队列：保证同一文件的写入串行，避免竞态 */
  private queue: Promise<void> = Promise.resolve();
  /** 本地源（rbac/ai 整体委托；iam 的口令摘要与会话也委托给它，避免进项目文件） */
  private fallback?: ConfigSource;

  constructor(project: WorkspaceProject, port: WorkspacePort, appId: string, fallback?: ConfigSource) {
    this.project = project;
    this.port = port;
    this.appId = appId;
    this.fallback = fallback;
    // fallback 必须给：iam 的口令/会话键靠它落地，缺了会导致「配了密码刷新就丢」
    if (!fallback) {
      console.warn("[modu] WorkspaceConfigSource 未注入本地兜底源，iam 口令与会话将不持久化");
    }
  }

  /** 从项目目录加载全部配置到内存（bootstrap 里 await） */
  async loadFromProject(): Promise<{ loaded: ConfigName[]; specs: number }> {
    const loaded: ConfigName[] = [];

    // pages：扫 specs 目录
    const tree = await this.port.listModu(this.project);
    const specFiles = collectSpecFiles(tree);
    const texts = await Promise.all(
      specFiles.map(async (path) => ({ path, text: (await this.port.readFile(this.project, path)) ?? "" })),
    );
    const { specs, issues } = collectSpecs(texts);
    // 项目级 i18n（P2 v1）：并入每页 spec.labels，页面标签优先
    const i18nText = await this.port.readFile(this.project, ".modu/i18n.json");
    if (i18nText !== undefined) {
      try {
        const labels = JSON.parse(i18nText) as Record<string, string>;
        if (labels && typeof labels === "object" && !Array.isArray(labels)) {
          for (const spec of specs) {
            const record = spec as unknown as Record<string, unknown>;
            record.labels = { ...labels, ...((record.labels as Record<string, string> | undefined) ?? {}) };
          }
        }
      } catch {
        console.warn("[modu] .modu/i18n.json 解析失败，跳过项目文案");
      }
    }
    this.cache.set(this.keyOf("pages"), specs);
    this.specIds = specs.map((spec) => spec.id);
    this.issues = issues;
    loaded.push("pages");

    // 其余：单文件
    for (const name of FILE_NAMES) {
      const text = await this.port.readFile(this.project, fileOf(name));
      if (text === undefined) continue;
      try {
        this.cache.set(this.keyOf(name), JSON.parse(text) as unknown);
        loaded.push(name);
      } catch {
        console.warn(`[modu] 项目文件解析失败，已跳过：${fileOf(name)}`);
      }
    }

    // iam：授权数据进文件（无凭据）；口令摘要与会话在本地键，read 时合并（§1b 凭据模型）
    const iamText = await this.port.readFile(this.project, ".modu/iam.json");
    if (iamText !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(iamText) as unknown;
      } catch (error) {
        this.issues.push({
          file: ".modu/iam.json",
          reason: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
          hint: "检查文件是否是合法 JSON（常见：少逗号、多了注释）",
        });
        parsed = undefined;
      }
      if (parsed !== undefined) {
        const { auth, problem, stripped } = sanitizeIamAuth(parsed);
        if (!auth) {
          this.issues.push({
            file: ".modu/iam.json",
            reason: problem ?? "形状不合法",
            hint: "iam.json 需含 version:1 与 users 数组（授权数据；passwordHash/session 不允许出现在文件里）",
          });
        } else {
          if (stripped) {
            // 防御性剥离也要说出来：文件里出现凭据字段说明有工具/人破了纪律
            this.issues.push({
              file: ".modu/iam.json",
              reason: `发现并剥离了凭据字段（${stripped}）—— 项目文件永不承载口令材料（studio-scope §1b）`,
              hint: "检查是哪个工具把 passwordHash 写进了 iam.json，修掉源头",
            });
          }
          this.cache.set(this.keyOf("iam"), auth);
          loaded.push("iam");
        }
      }
    }
    return { loaded, specs: specs.length };
  }

  /** 项目里有哪些文件加载失败了（供工作区页展示） */
  loadIssues(): WorkspaceLoadIssue[] {
    return this.issues;
  }

  private keyOf(name: ConfigName): string {
    return `oct-modu:${this.appId}:${name}:v1`;
  }

  read<T>(name: ConfigName): T | undefined {
    // iam：文件里的授权数据 + 本地键里的口令/会话，合成完整运行态给 store（store 零感知）
    if (name === "iam") return this.readIam() as T | undefined;
    // 凭据/运行态配置委托本地源（读到的仍是同一份数据，只是不进项目文件）
    if (LOCAL_ONLY.includes(name)) return this.fallback?.read<T>(name);
    return this.cache.get(this.keyOf(name)) as T | undefined;
  }

  private readIam(): IamState | undefined {
    const auth = this.cache.get(this.keyOf("iam")) as IamAuthFile | undefined;
    if (!auth) return undefined; // 没有 iam.json → 交回 store 走种子（与其它配置的兜底一致）
    const credentials = this.fallback?.read<IamCredentials>(IAM_LOCAL_KEYS.credentials);
    const session = this.fallback?.read<IamSession>(IAM_LOCAL_KEYS.session);
    return mergeIamState(auth, credentials, session ?? undefined);
  }

  write(name: ConfigName, value: unknown): void {
    if (name === "iam") {
      this.writeIam(value);
      return;
    }
    if (LOCAL_ONLY.includes(name)) {
      this.fallback?.write(name, value);
      return;
    }
    this.cache.set(this.keyOf(name), value);
    this.queue = this.queue.then(() => this.persist(name, value)).catch((error) => {
      console.warn(`[modu] 项目文件写入失败：${fileOf(name)}`, error);
    });
  }

  private writeIam(value: unknown): void {
    // iamStore 提交的总是完整运行态；拆成「授权数据 → 文件 / 口令+会话 → 本地键」
    const { auth, credentials, session } = splitIamState(value as IamState);
    this.cache.set(this.keyOf("iam"), auth);
    this.fallback?.write(IAM_LOCAL_KEYS.credentials, credentials);
    this.fallback?.write(IAM_LOCAL_KEYS.session, session);
    this.queue = this.queue.then(() => this.persist("iam", auth)).catch((error) => {
      console.warn(`[modu] 项目文件写入失败：.modu/iam.json`, error);
    });
  }

  remove(name: ConfigName): void {
    if (name === "iam") {
      this.cache.delete(this.keyOf("iam"));
      this.fallback?.remove(IAM_LOCAL_KEYS.credentials);
      this.fallback?.remove(IAM_LOCAL_KEYS.session);
      return;
    }
    if (LOCAL_ONLY.includes(name)) {
      this.fallback?.remove(name);
      return;
    }
    this.cache.delete(this.keyOf(name));
  }

  keys(): string[] {
    return [...this.cache.keys()];
  }

  private async persist(name: ConfigName, value: unknown): Promise<void> {
    if (name === "pages") {
      const next = Array.isArray(value) ? (value as SpecLike[]) : [];
      const { write, remove } = diffSpecFiles(next, this.specIds);
      for (const spec of write) {
        await this.port.writeFile(
          this.project,
          `${SPECS_DIR}/${spec.id}.json`,
          `${JSON.stringify(spec, null, 2)}\n`,
        );
      }
      for (const id of remove) {
        await this.port.writeFile(this.project, `${SPECS_DIR}/${id}.json`, "");
      }
      this.specIds = next.map((spec) => spec.id);
      return;
    }
    await this.port.writeFile(this.project, fileOf(name), `${JSON.stringify(value, null, 2)}\n`);
  }
}

function collectSpecFiles(entries: Array<{ path: string; isDirectory: boolean; children?: unknown }>): string[] {
  const out: string[] = [];
  const walk = (list: Array<{ path: string; isDirectory: boolean; children?: unknown }>): void => {
    for (const entry of list) {
      if (entry.isDirectory) {
        walk((entry.children as typeof list) ?? []);
        continue;
      }
      if (entry.path.startsWith(`${SPECS_DIR}/`) && entry.path.endsWith(".json")) out.push(entry.path);
    }
  };
  walk(entries);
  return out.sort();
}
