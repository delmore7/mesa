/**
 * `--target uat|prod` 的目标解析（N 卡 R2-B B3；环境模型见任务卡 §4.0）。
 *
 * 这个函数很小，但它是「驾驶舱不碰生产文件」这条承诺的落点：
 * `modu apply --target uat` 必须打到**派生目录**，而 `--target prod` 才是项目自己。
 * 判错一个字符，审批过的提案就直接写进生产配置。
 *
 * 三条纪律：
 *   1. **prod 是内置目标，不能被环境登记表顶掉**——有人真建了一个叫 `prod` 的环境时，
 *      静默按环境走是最坏的选项：他以为在改 UAT，实际在改 prod。这里直接报冲突。
 *   2. **找不到就报名字**，并给出下一步（`modu env create <name>`），
 *      而不是退回项目目录——退回等于「拼错环境名 = 直接改生产」。
 *   3. **名字里不许有路径成分**：`../x` 这种输入在这里就挡掉，不指望下游 `path.join` 兜底。
 */
export interface TargetEnvEntry {
  name: string;
  /** 绝对路径（登记表里存的就是绝对路径） */
  dir: string;
  appId?: string;
}

export interface ResolveTargetInput {
  /** `prod` / 已登记的环境名（如 `uat`） */
  target: string;
  /** 项目根目录（prod 目标的落点） */
  projectDir: string;
  envs: TargetEnvEntry[];
}

export type TargetResolution =
  | { ok: true; name: string; dir: string; isProd: boolean; appId?: string }
  | { ok: false; problems: string[] };

/** 内置目标：只有一个（prod 就是项目自身，不需要登记） */
export const PROD_TARGET = "prod";

export function resolveTarget(input: ResolveTargetInput): TargetResolution {
  const name = String(input.target ?? "").trim();
  if (name === "") return { ok: false, problems: ["缺 target（prod 或已登记的环境名）"] };
  if (name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    return { ok: false, problems: [`target 不能是路径：${name}（只收目标名，目录由登记表决定）`] };
  }
  if (name.split("/").some((segment) => segment === "..")) {
    return { ok: false, problems: [`target 不能包含 ..：${name}`] };
  }

  if (name === PROD_TARGET) {
    // 内置目标优先，但「有人登记了同名环境」必须显式冲突，不能二选一蒙过去
    const clash = input.envs.find((entry) => entry.name === PROD_TARGET);
    if (clash) {
      return {
        ok: false,
        problems: [
          `环境登记表里有一个叫 ${PROD_TARGET} 的环境（${clash.dir}）`,
          "    prod 是内置目标（= 项目目录本身），与同名环境冲突；请给那个环境改名（modu env create 换名重建）",
        ],
      };
    }
    return { ok: true, name: PROD_TARGET, dir: input.projectDir, isProd: true };
  }

  const env = input.envs.find((entry) => entry.name === name);
  if (!env) {
    const available = input.envs.map((entry) => entry.name);
    return {
      ok: false,
      problems: [
        `没有登记名为 ${name} 的环境`,
        // 无论有没有别的环境，都给下一步：拼错环境名时最需要的是「怎么建对的」
        available.length > 0
          ? `    已登记：${available.join("、")}（prod 始终可用）；要新建请 modu env create ${name} --project <目录>`
          : "    还没有任何环境：先跑 `modu env create uat --project <目录>`",
      ],
    };
  }
  return { ok: true, name: env.name, dir: env.dir, isProd: false, appId: env.appId };
}

/** 打印用：`prod（/path/to/project）` */
export function describeTarget(resolution: Extract<TargetResolution, { ok: true }>): string {
  return `${resolution.name}（${resolution.dir}）`;
}
