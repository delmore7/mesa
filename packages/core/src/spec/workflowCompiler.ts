/**
 * 外部工作流引擎 definition.form → modu PageSpec 编译器（M3/L18，workflow-binding.md §3.4/§10.2-M3）。
 *
 * 立场（铁律 8）：引擎是流程与表单声明的事实源，modu 不重造渲染器——本编译器把
 * 引擎的表单声明（JSON Schema + `x-wf` 扩展 + MBEL rules）**取子集**转译成 modu 的
 * DataForm 字段声明，单据渲染仍走 modu 自己的物料。**超出子集的构造一律编译期
 * 报错并列出字段/规则名，绝不静默丢**（§8 验收 2）。
 *
 * 输入形状（workflow-server contracts/schemas/workflow-form.schema.json，2026-11-07 实测）：
 *   { schemaVersion, key, name, version, jsonSchema: { type:"object", properties, required? },
 *     uiSchema?: { layout: [...] }, rules?: [{ id, target, effect, expression: { dialect:"standard", source, ... } }] }
 *
 * 映射表（x-wf.widget → modu DataForm 字段 type）：
 *   input→text · textarea→textarea · number→number · date→date · dateRange→dateRange ·
 *   time→time · select→select · radio→radio · checkbox→checkbox · multiSelect→tags（⚠ 近似，带 warning）
 *   person/orgUnit/attachment/image/formula/description/detailTable → **编译期报错**（modu 无对应控件，
 *   或需要 EditableTable 列元数据合同扩展——见 workflow-binding.md §3 的 2 号活）。
 *
 * rules 映射（引擎 ruleContext = { form: <表单值> }，表达式引用 `form.<field>`）：
 *   effect visible/required/readonly → DataForm 的 visibleIf / requiredIf / readonlyIf；
 *   effect value → 编译期报错（DataForm 无取值位：写值必须走命令，不在渲染层发生）；
 *   表达式优先编译成**结构化条件**（单比较子句，静态可推理、不依赖求值内核）；
 *   结构化收不下时落 `{ expr: <源码> }`（DataForm 字段条件的表达式形态，env 只有 form 一个根），
 *   源码原样透传——双端同一个 MBEL 方言（workflow-binding.md §10.1-D）；
 *   引用 `form` 之外的根（user/row/now…）→ 编译期报错：modu 侧 env 里没有这些名字，
 *   放进去只会得到「运行期条件恒不成立」，比报错难查得多。
 *
 * 钉版（§3.4「按 formKey+formVersion 失效重编」）：`workflowFormFingerprint` 给表单声明
 * 一个稳定指纹（FNV-1a 64，重排键不敏感？——不，逐字稳定：同一份 JSON 永远同指纹）；
 * `compileStaleness` 用「重编一次比对指纹」回答「要不要重编」。指纹是变更检测，不是安全哈希。
 */

/** 编译错误（带定位；errors 非空 = 拒绝产出 spec，调用方不得应用） */
export interface WorkflowCompileError {
  /** 定位：字段名 / 规则 id / 顶层键 */
  at: string;
  message: string;
}

/** 可重编的钉版元数据（调用方随 spec 落盘，供失效比对） */
export interface WorkflowCompileMeta {
  definitionKey: string;
  formKey: string;
  formVersion: string | number;
  /** 表单声明的稳定指纹（FNV-1a 64；变更检测用，非安全哈希） */
  formFingerprint: string;
  compiledAt: string;
}

export type WorkflowCompileResult =
  | { ok: true; spec: Record<string, unknown>; meta: WorkflowCompileMeta; warnings: string[] }
  | { ok: false; errors: WorkflowCompileError[] };

/** modu DataForm 支持的字段类型（contracts/data.ts 的枚举，此处映射目标） */
const WIDGET_MAP: Record<string, { type: string; warning?: string }> = {
  input: { type: "text" },
  textarea: { type: "textarea" },
  number: { type: "number" },
  date: { type: "date" },
  dateRange: { type: "dateRange" },
  time: { type: "time" },
  select: { type: "select" },
  radio: { type: "radio" },
  checkbox: { type: "checkbox" },
  multiSelect: { type: "tags", warning: "multiSelect 映射为 modu tags（多值近似）；如需精确多选控件请评估 DataForm 合同扩展" },
};

/** 引擎有、modu 没有的控件：编译期报错（不得静默降级——丢了就是渲染与声明不一致） */
const WIDGET_UNSUPPORTED = new Set(["person", "orgUnit", "attachment", "image", "formula", "description", "detailTable"]);

/** 表达式条件源码上限（与引擎契约 `source ≤ 8192` 同值；超了在校验期就会被拒，这里提前说清楚） */
const EXPRESSION_MAX = 8192;

/** 引擎 rule effect → DataForm 字段上的联动位（value 不在其中：写值是命令的事） */
const EFFECT_SLOT: Record<string, string> = { visible: "visibleIf", required: "requiredIf", readonly: "readonlyIf" };
/** 单比较子句：`form.<field> <op> <literal>`；op ∈ == === != !== > >= < < in */
const CLAUSE_RE = /^\s*form\.([A-Za-z_][A-Za-z0-9_]*)\s*(===|==|!==|!=|>=|<=|>|<|\bin\b)\s*([^]+?)\s*$/;

/** 字面量解析：数字 / 布尔 / null / 单双引号字符串 / [..] 数组（in 用） */
function parseLiteral(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return { ok: true, value: Number(t) };
  if (t === "true") return { ok: true, value: true };
  if (t === "false") return { ok: true, value: false };
  if (t === "null") return { ok: true, value: null };
  if (/^'[^']*'$/.test(t) || /^"[^"]*"$/.test(t)) return { ok: true, value: t.slice(1, -1) };
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1).trim();
    if (inner === "") return { ok: true, value: [] };
    const parts = splitTopLevel(inner);
    if (parts === null) return { ok: false };
    const values: unknown[] = [];
    for (const part of parts) {
      const one = parseLiteral(part);
      if (!one.ok) return { ok: false };
      values.push(one.value);
    }
    return { ok: true, value: values };
  }
  return { ok: false };
}

/** 顶层逗号切分（忽略引号内的逗号；不带转义支持——引擎字面量场景够用） */
function splitTopLevel(text: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote) return null;
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/** 把 MBEL 单比较子句解析成 modu 结构化条件；解析不了返回 null（调用方报错） */
export function parseRuleClause(source: string): { field: string; condition: Record<string, unknown> } | null {
  const match = CLAUSE_RE.exec(source);
  if (!match) return null;
  const [, field, op, literalText] = match;
  const parsed = parseLiteral(literalText);
  if (!parsed.ok) return null;
  const key = op === "===" || op === "==" ? "eq" : op === "!==" || op === "!=" ? "ne" : op === ">" ? "gt" : op === ">=" ? "gte" : op === "<" ? "lt" : op === "<=" ? "lte" : "in";
  return { field: field!, condition: { [key]: parsed.value } };
}

/**
 * 表达式里出现了哪些「点号左边的根」（先剥字符串字面量再扫）。
 *
 * 只做**词法**预检，不是完整的作用域分析：目的是挡住 `user.x` / `row.y` / `ctx.z` 这类
 * 「modu 侧 env 里根本没有」的引用——它们在求值期只会得到 unknown name，条件位拿到的是
 * 「不成立」，于是字段莫名消失、必填莫名不生效。宁可编译期拒绝并说出根名。
 */
export function formRootsOf(source: string): string[] {
  const stripped = source.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
  const roots = new Set<string>();
  for (const match of stripped.matchAll(/(?<![\w.$])([A-Za-z_][A-Za-z0-9_]*)\s*\./g)) roots.add(match[1]!);
  return [...roots];
}

/** 稳定指纹（FNV-1a 64 位，hex）：同一份表单声明永远同值；改任何字节即变 */
export function workflowFormFingerprint(form: unknown): string {
  const text = JSON.stringify(form);
  let hash = 0xcbf29ce484222325n;
  const fnvPrime = 0x100000001b3n;
  const mask64 = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * fnvPrime) & mask64;
  }
  return hash.toString(16).padStart(16, "0");
}

/** 钉版失效判定：重编指纹 ≠ 上次落盘指纹 → 需要 recompile */
export function compileStaleness(definition: unknown, previous: Pick<WorkflowCompileMeta, "formFingerprint">): { stale: boolean; fingerprint: string } {
  const form = (definition as { form?: unknown } | null)?.form;
  const fingerprint = workflowFormFingerprint(form);
  return { stale: fingerprint !== previous.formFingerprint, fingerprint };
}

export function compileWorkflowForm(definition: unknown, options: { id: string; title: string; app?: string; group?: string; now?: () => string } = { id: "wf-form", title: "外部表单" }): WorkflowCompileResult {
  const errors: WorkflowCompileError[] = [];
  const warnings: string[] = [];
  const def = definition as Record<string, unknown> | null;
  if (!def || typeof def !== "object" || Array.isArray(def)) {
    return { ok: false, errors: [{ at: "definition", message: "definition 必须是对象" }] };
  }
  const form = def.form as Record<string, unknown> | null;
  if (!form || typeof form !== "object") {
    return { ok: false, errors: [{ at: "form", message: "definition.form 缺失（编译器只吃带表单声明的 definition）" }] };
  }
  const dialectOk = (form.schemaVersion === "1.0" || form.schemaVersion === undefined);
  if (!dialectOk) errors.push({ at: "form.schemaVersion", message: `不支持的 schemaVersion：${String(form.schemaVersion)}（契约是 1.0）` });

  const jsonSchema = form.jsonSchema as Record<string, unknown> | undefined;
  if (!jsonSchema || jsonSchema.type !== "object" || typeof jsonSchema.properties !== "object" || jsonSchema.properties === null) {
    return { ok: false, errors: [{ at: "form.jsonSchema", message: "jsonSchema 必须是 type:object 且带 properties" }] };
  }
  const properties = jsonSchema.properties as Record<string, Record<string, unknown>>;
  const requiredList = Array.isArray(jsonSchema.required) ? (jsonSchema.required as string[]) : [];
  const supportedTop = new Set(["type", "properties", "required", "additionalProperties"]);
  for (const key of Object.keys(jsonSchema)) {
    if (!supportedTop.has(key)) {
      errors.push({ at: `form.jsonSchema.${key}`, message: `jsonSchema 顶层键 ${key} 超出子集（支持 type/properties/required/additionalProperties）` });
    }
  }

  const fields: Record<string, unknown>[] = [];
  const fieldNames = new Set<string>();
  for (const [name, raw] of Object.entries(properties)) {
    fieldNames.add(name);
    const xwf = (raw["x-wf"] ?? {}) as Record<string, unknown>;
    const widget = typeof xwf.widget === "string" ? xwf.widget : inferWidget(raw);
    if (WIDGET_UNSUPPORTED.has(widget)) {
      errors.push({
        at: `form.jsonSchema.properties.${name}`,
        message: `控件 ${widget} 在 modu 无对应物料（person/orgUnit/attachment/image/formula/description/detailTable 超出子集）——请在引擎侧改用受支持控件。detailTable 还要编译器产出 EditableTable（列元数据合同已就位，§3 活 2），本版本不产出`,
      });
      continue;
    }
    const mapped = WIDGET_MAP[widget];
    if (!mapped) {
      errors.push({ at: `form.jsonSchema.properties.${name}`, message: `未知 x-wf.widget：${widget}` });
      continue;
    }
    if (mapped.warning) warnings.push(`字段 ${name}：${mapped.warning}`);
    if (widget === "select" || widget === "radio") {
      const xwfOptions = Array.isArray(xwf.options) ? (xwf.options as Array<{ value: unknown; label?: unknown }>) : undefined;
      const enumValues = Array.isArray(raw.enum) ? (raw.enum as unknown[]) : undefined;
      if (!xwfOptions && !enumValues) {
        errors.push({ at: `form.jsonSchema.properties.${name}`, message: "select/radio 需要 x-wf.options 或 JSON Schema enum（没有选项就没有可渲染的控件）" });
        continue;
      }
    }
    const field: Record<string, unknown> = {
      name,
      label: typeof xwf.label === "string" ? xwf.label : name,
      type: mapped.type,
      required: requiredList.includes(name),
    };
    if (typeof xwf.placeholder === "string") field.placeholder = xwf.placeholder;
    if (typeof xwf.dictCode === "string" && xwf.dictCode !== "") field.dict = xwf.dictCode;
    if (typeof raw.minimum === "number") field.min = raw.minimum;
    if (typeof raw.maximum === "number") field.max = raw.maximum;
    if (typeof raw.minLength === "number") field.maxLength = raw.minLength;
    if (typeof raw.maxLength === "number") field.maxLength = raw.maxLength;
    if (typeof raw.pattern === "string") {
      try {
        void new RegExp(raw.pattern);
        field.pattern = raw.pattern;
      } catch {
        errors.push({ at: `form.jsonSchema.properties.${name}.pattern`, message: `不是合法正则：${raw.pattern}` });
      }
    }
    type EnumOption = { value: unknown; label?: unknown };
    const optionsSource: EnumOption[] | undefined = Array.isArray(xwf.options)
      ? (xwf.options as EnumOption[])
      : Array.isArray(raw.enum)
        ? (raw.enum as unknown[]).map((v): EnumOption => ({ value: v }))
        : undefined;
    if (optionsSource) {
      field.options = optionsSource.map((option) => ({
        label: typeof option.label === "string" ? option.label : String(option.value),
        value: option.value,
      }));
    }
    const supportedFieldKeys = new Set(["type", "title", "description", "enum", "minimum", "maximum", "minLength", "maxLength", "pattern", "x-wf"]);
    const unsupportedConstraint = Object.keys(raw).find((k) => !supportedFieldKeys.has(k));
    if (unsupportedConstraint) {
      errors.push({ at: `form.jsonSchema.properties.${name}.${unsupportedConstraint}`, message: `字段约束 ${unsupportedConstraint} 超出子集（支持 type/enum/minimum/maximum/minLength/maxLength/pattern/x-wf）` });
    }
    // 已知键的**类型**错也必须报错（静默丢约束 = 渲染与声明不一致——与未知键同罪）
    const numericKeys = [
      ["minimum", false],
      ["maximum", false],
      ["minLength", true],
      ["maxLength", true],
    ] as const;
    for (const [key, integer] of numericKeys) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
        errors.push({ at: `form.jsonSchema.properties.${name}.${key}`, message: `必须是${integer ? "非负整数" : "有限数字"}，实际：${JSON.stringify(value)}` });
      }
    }
    if (raw.pattern !== undefined && typeof raw.pattern !== "string") {
      errors.push({ at: `form.jsonSchema.properties.${name}.pattern`, message: `必须是字符串，实际：${JSON.stringify(raw.pattern)}` });
    }
    if (raw.enum !== undefined && !Array.isArray(raw.enum)) {
      errors.push({ at: `form.jsonSchema.properties.${name}.enum`, message: `必须是数组，实际：${JSON.stringify(raw.enum)}` });
    }
    fields.push(field);
  }

  // —— rules：visible/required/readonly → 字段联动位（能静态化就静态化，收不下才透传源码） ——
  const rules = Array.isArray(form.rules) ? (form.rules as Array<Record<string, unknown>>) : [];
  const seenEffect = new Map<string, string>();
  for (const rule of rules) {
    const ruleId = String(rule.id ?? "<no-id>");
    const at = `form.rules[${ruleId}]`;
    const target = String(rule.target ?? "");
    const effect = String(rule.effect ?? "");
    const expression = rule.expression as Record<string, unknown> | undefined;
    if (!fieldNames.has(target)) {
      errors.push({ at, message: `target ${target} 不是 jsonSchema.properties 里声明的字段（detailTable 列目标随 detailTable 控件一并超出子集）` });
      continue;
    }
    const slot = EFFECT_SLOT[effect];
    if (slot === undefined) {
      errors.push({ at, message: `effect ${effect} 超出子集：DataForm 只有 visible/required/readonly 三个联动位（value 是写值，属命令侧）` });
      continue;
    }
    if (!expression || expression.dialect !== "standard" || typeof expression.source !== "string") {
      errors.push({ at, message: `expression 必须是 dialect:"standard" + source（Jexl/classic 不在契约内）` });
      continue;
    }
    if (expression.source.length > EXPRESSION_MAX) {
      errors.push({ at, message: `expression.source 超长（${expression.source.length} > ${EXPRESSION_MAX}）：引擎契约上限` });
      continue;
    }
    const clause = parseRuleClause(expression.source);
    if (!clause) {
      // 结构化收不下（组合 / 跨字段 / 函数调用）：根只有 form 就原样透传源码
      const foreign = formRootsOf(expression.source).filter((root) => root !== "form");
      if (foreign.length > 0) {
        errors.push({ at, message: `表达式引用了 form 之外的根：${foreign.join("、")}（modu 侧 env 只有 form，别的名字求值期一律 unknown name）` });
        continue;
      }
    } else if (!fieldNames.has(clause.field)) {
      errors.push({ at, message: `表达式引用了未声明字段 form.${clause.field}（jsonSchema.properties 里没有）` });
      continue;
    }
    const effectKey = `${target}:${effect}`;
    if (seenEffect.has(effectKey)) {
      errors.push({ at, message: `字段 ${target} 的 ${effect} 效果有多条规则（引擎按序覆盖，modu 条件位是单槽）——请在引擎侧合并` });
      continue;
    }
    seenEffect.set(effectKey, ruleId);
    const field = fields.find((f) => f.name === target);
    if (field) field[slot] = clause ? { field: clause.field, ...clause.condition } : { expr: expression.source };
  }

  // —— uiSchema.layout：仅用 fields 顺序重排（section 分组是引擎渲染概念，modu 平铺）——
  const layout = (form.uiSchema as { layout?: Array<{ fields?: string[] }> } | undefined)?.layout;
  if (Array.isArray(layout)) {
    const ordered: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const group of layout) {
      for (const name of group.fields ?? []) {
        const field = fields.find((f) => f.name === name);
        if (field && !seen.has(name)) {
          ordered.push(field);
          seen.add(name);
        }
      }
    }
    for (const field of fields) if (!seen.has(String(field.name))) ordered.push(field);
    if (ordered.length !== fields.length) warnings.push("uiSchema.layout 有字段没在 jsonSchema.properties 里声明（已忽略）");
    fields.length = 0;
    fields.push(...ordered);
    warnings.push("uiSchema 的 section 分组未编译（modu DataForm 平铺布局）；字段顺序按 layout.fields");
  }

  if (errors.length > 0) return { ok: false, errors };

  const defKey = typeof def.key === "string" ? def.key : "unknown";
  const meta: WorkflowCompileMeta = {
    definitionKey: defKey,
    formKey: typeof form.key === "string" ? form.key : defKey,
    formVersion: (form.version ?? def.version ?? "0") as string | number,
    formFingerprint: workflowFormFingerprint(form),
    compiledAt: options.now ? options.now() : new Date().toISOString(),
  };
  const spec: Record<string, unknown> = {
    version: 2,
    id: options.id,
    title: options.title,
    ...(options.app ? { app: options.app } : {}),
    ...(options.group ? { group: options.group } : {}),
    description: `由外部工作流表单 ${meta.formKey}@${meta.formVersion} 编译（指纹 ${meta.formFingerprint}）；重编口径见 workflow-binding.md §10.2-M3`,
    root: "root",
    elements: {
      root: { type: "DataForm", props: { fields } },
    },
  };
  return { ok: true, spec, meta, warnings };
}

/** 无 x-wf 时的控件推断（最小口径：类型 → 常用控件；显式 x-wf 永远优先） */
function inferWidget(property: Record<string, unknown>): string {
  const type = property.type;
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "checkbox";
  if (Array.isArray(property.enum)) return "select";
  if (type === "string" && property.format === "date") return "date";
  return "input";
}
