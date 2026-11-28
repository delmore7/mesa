/**
 * MBEL AST 文本解析 → 引用采集（business-logic.md §3.2 / §7）。
 *
 * `dump_ast("row.cod > params.cod && row.ph < 6")` 返回形如
 *   `bin(&&,bin(>,member(id:row.cod),member(id:params.cod)),bin(<,member(id:row.ph),int:6))`
 * 的 S-表达式文本。其中 `member(id:…)` / 顶层 `id:…` 就是表达式引用的**变量**；
 * 引用采集（collectRefs）用它做两件事：
 *   - 定义期：表达式引用的顶层名必须 ⊆ env 声明的键（§1.4 断言 3，逐一对齐）；
 *   - 规则校验：RuleSpec.inputs 与实际引用对齐（validateLogic）。
 *
 * 注意 `call(id:count,id:items)` 里第一个 `id:` 是**被调用函数名**（count），
 * 不是变量引用——解析时按位置跳过。`ptr:#.price` 是相对过滤的绑定引用，不是顶层名。
 *
 * 本模块名义同步，实际依赖内核已加载：调用方必须先 `await loadKernel()`；
 * 未就绪时抛 KernelNotReadyError，**不得返回空集合**（空集合会被校验器当成「没有引用」放行）。
 */
import { getKernelSync } from "./kernel.ts";

/** 未就绪时明确报错（见文件头），绝不返回空集合 */
export function collectRefs(source: string): string[] {
  const roots = new Set<string>();
  walk(astTree(source), false, roots);
  return [...roots].sort();
}

/** dump_ast → 解析树（校验器做内联阈值扫描等 AST 级检查用，§3.6） */
export function astTree(source: string): DumpNode {
  const ast = getKernelSync().dumpAst(source);
  if (ast.startsWith('{"$error"')) {
    // dump_ast 对语法错误返回 {"$error": …}——交给调用方按语法错误处理
    throw new Error(`表达式无法解析（dump_ast）：${ast}`);
  }
  return parseDump(ast);
}

export interface DumpNode {
  /** 节点名：bin / member / call / index / …；叶子为 int/str/id/ptr 等 */
  readonly name: string;
  /** 叶子值（key 后面的文本，如 `id:row.cod` 的 `row.cod`） */
  readonly value?: string;
  readonly children: DumpNode[];
}

function walk(node: DumpNode, isCallee: boolean, out: Set<string>): void {
  if (node.name === "call") {
    // 第一个子节点是被调用函数名（id:count），不是变量引用
    node.children.forEach((child, index) => walk(child, index === 0, out));
    return;
  }
  if (node.children.length === 0) {
    if (node.name === "id" && !isCallee && node.value) {
      // `member(id:row.cod)` / 顶层 `id:flag` —— 顶层名取第一段
      out.add(node.value.split(".")[0]!);
    }
    // ptr:#.price（相对过滤）/ int / str / float / bool … 均非顶层引用
    return;
  }
  for (const child of node.children) walk(child, false, out);
}

// ---------------------------------------------------------------- dump 文本解析

/**
 * 递归下降解析 dump_ast 文本。节点形态：
 *   `name(arg,arg)`   调用/运算符（bin / member / call / cond …）
 *   `name{key:value,…}` 对象字面量（map{id:sku:member(...),…}）——条目前缀 `id:` 是
 *                       「键是标识符」的标记，键本身不是变量引用（walk 不采集）
 *   `name[elem,…]`    数组字面量（arr[] / arr[int:1,…]）
 *   `key:value`       叶子（id:row.cod / int:6 / str:"a(b)" / ptr:#.price）
 */
function parseDump(text: string): DumpNode {
  let pos = 0;

  function parseNode(): DumpNode {
    skipSpaces();
    // 节点名可能是标识符（member/call/id/int…），也可能是运算符符号（&&、>、==…）；
    // 括号/方括号/花括号必须排除在名字之外——它们是节点形态的分隔符
    const nameMatch = /^[^(),:[\]{}\s]+/.exec(text.slice(pos));
    if (!nameMatch) throw new Error(`dump_ast 文本无法解析（位置 ${pos}）：${text.slice(pos, pos + 30)}`);
    const name = nameMatch[0];
    pos += name.length;
    skipSpaces();
    if (text[pos] === "{") {
      // 对象字面量：条目 `id:<key>:<值节点>`，逗号分隔
      pos += 1;
      const entries: DumpNode[] = [];
      skipSpaces();
      if (text[pos] === "}") {
        pos += 1;
        return { name, children: entries };
      }
      for (;;) {
        skipSpaces();
        const prefix = /^[^:,{}\s]+/.exec(text.slice(pos));
        if (!prefix || prefix[0] !== "id") {
          throw new Error(`dump_ast 对象字面量条目无法解析（位置 ${pos}，期望 id:<键>:<值>）：${text.slice(pos, pos + 30)}`);
        }
        pos += prefix[0].length + 1; // "id:" 前缀连同冒号
        const keyMatch = /^[^:,{}\s]+/.exec(text.slice(pos));
        if (!keyMatch) throw new Error(`dump_ast 对象字面量键无法解析（位置 ${pos}）：${text.slice(pos, pos + 30)}`);
        const key = keyMatch[0];
        pos += key.length;
        if (text[pos] !== ":") {
          throw new Error(`dump_ast 对象字面量条目缺少值（位置 ${pos}）：${text.slice(pos, pos + 30)}`);
        }
        pos += 1;
        const valueNode = parseNode();
        // 键不是引用（walk 只下钻值节点）；名字用 entry 避免被当成 id 叶子
        entries.push({ name: "entry", value: key, children: [valueNode] });
        skipSpaces();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "}") {
          pos += 1;
          break;
        }
        throw new Error(`dump_ast 对象字面量无法解析（位置 ${pos}，期望 , 或 }）：${text.slice(pos, pos + 30)}`);
      }
      return { name, children: entries };
    }
    if (text[pos] === "[") {
      // 数组字面量：元素是完整节点，逗号分隔
      pos += 1;
      const children: DumpNode[] = [];
      skipSpaces();
      if (text[pos] === "]") {
        pos += 1;
        return { name, children };
      }
      for (;;) {
        children.push(parseNode());
        skipSpaces();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "]") {
          pos += 1;
          break;
        }
        throw new Error(`dump_ast 数组字面量无法解析（位置 ${pos}，期望 , 或 ]）：${text.slice(pos, pos + 30)}`);
      }
      return { name, children };
    }
    if (text[pos] !== "(") {
      // 叶子的值部分：`id:row.cod` / `int:6` / `str:"a(b)"` —— 读到深度 0 的 `,` `)` `]` `}` 为止
      if (text[pos] === ":") {
        pos += 1;
        const value = readLeafValue();
        return { name, value, children: [] };
      }
      return { name, children: [] };
    }
    pos += 1; // (
    const children: DumpNode[] = [];
    skipSpaces();
    if (text[pos] === ")") {
      pos += 1;
      return { name, children };
    }
    for (;;) {
      children.push(parseNode());
      skipSpaces();
      /*
       * 成员链的胶合后缀（dump_ast 对 ≥3 级链的形态）：`member(member(id:a.b).c)`
       * —— 外层 member 的后缀 `.c` 直接粘在内层闭括号后，没有逗号分隔。
       * 解析成 name:"suffix" 的非引用节点（walk 只采集 id: 叶子，后缀不产生新根）；
       * 4+ 级链逐个后缀连续出现，循环消化。
       */
      while (text[pos] === ".") {
        pos += 1;
        const suffix = /^[^(),:[\]{}\s]+/.exec(text.slice(pos));
        if (!suffix) throw new Error(`dump_ast 成员链后缀无法解析（位置 ${pos}）：${text.slice(pos, pos + 30)}`);
        children.push({ name: "suffix", value: suffix[0], children: [] });
        pos += suffix[0].length;
        skipSpaces();
      }
      if (text[pos] === ",") {
        pos += 1;
        continue;
      }
      if (text[pos] === ")") {
        pos += 1;
        break;
      }
      throw new Error(`dump_ast 文本无法解析（位置 ${pos}，期望 , 或 )）：${text.slice(pos, pos + 30)}`);
    }
    return { name, children };
  }

  function readLeafValue(): string {
    skipSpaces();
    if (text[pos] === '"') {
      const start = pos;
      pos += 1;
      while (pos < text.length) {
        if (text[pos] === "\\") {
          pos += 2;
          continue;
        }
        if (text[pos] === '"') {
          pos += 1;
          break;
        }
        pos += 1;
      }
      return text.slice(start, pos);
    }
    const start = pos;
    while (pos < text.length && text[pos] !== "," && text[pos] !== ")" && text[pos] !== "]" && text[pos] !== "}") pos += 1;
    return text.slice(start, pos).trim();
  }

  function skipSpaces(): void {
    while (pos < text.length && /\s/.test(text[pos]!)) pos += 1;
  }

  const tree = parseNode();
  skipSpaces();
  if (pos !== text.length) {
    throw new Error(`dump_ast 文本有多余内容（位置 ${pos}）：${text.slice(pos, pos + 30)}`);
  }
  return tree;
}
