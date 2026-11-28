import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const contractsDir = new URL("../", import.meta.url);
const root = new URL("../", contractsDir);
const schemasDir = new URL("schemas/", contractsDir);
const examplesDir = new URL("examples/", contractsDir);

const expressionId = "https://workflow.dev/schemas/workflow-expression.schema.json";
const formId = "https://workflow.dev/schemas/workflow-form.schema.json";
const definitionId = "https://workflow.dev/schemas/workflow-definition.schema.json";

const errors = [];
const fail = (message) => errors.push(message);
const readJson = async (url) => JSON.parse(await readFile(url, "utf8"));

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
addFormats(ajv);

const schemas = {
  expression: await readJson(new URL("workflow-expression.schema.json", schemasDir)),
  form: await readJson(new URL("workflow-form.schema.json", schemasDir)),
  definition: await readJson(new URL("workflow-definition.schema.json", schemasDir)),
};
for (const schema of Object.values(schemas)) ajv.addSchema(schema);

const validateAgainst = (schemaId, value, label) => {
  const validate = ajv.getSchema(schemaId);
  if (!validate) {
    fail(`${label}: schema not registered: ${schemaId}`);
    return false;
  }
  if (!validate(value)) {
    for (const error of validate.errors ?? []) {
      fail(`${label}: ${error.instancePath || "/"} ${error.message}`);
    }
    return false;
  }
  return true;
};

const propertySample = (schema) => {
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "integer":
    case "number":
      return Math.max(Number(schema.minimum ?? 0), 600001);
    case "boolean":
      return true;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return schema.enum?.[0] ?? "sample";
  }
};

const sampleForm = (jsonSchema) => {
  const out = {};
  for (const [key, property] of Object.entries(jsonSchema.properties ?? {})) {
    out[key] = propertySample(property);
  }
  return out;
};

const mbelTypeNames = {
  boolean: "bool",
  int: "int",
  float: "float",
  string: "string",
  array: "array",
  map: "map",
};
const typeName = (resultType) => mbelTypeNames[resultType] ?? resultType;

const mbel = await (async () => {
  const bytes = await readFile(
    new URL("packages/expression-mbel/wasm/mbel.wasm", root),
  );
  const expected = (
    await readFile(
      new URL("packages/expression-mbel/wasm/mbel.wasm.sha256", root),
      "utf8",
    )
  ).trim().split(/\s+/)[0];
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (expected !== actual) {
    fail(`mbel.wasm checksum mismatch: expected ${expected}, got ${actual}`);
  }
  const module = await WebAssembly.compile(bytes, {
    builtins: ["js-string"],
    importedStringConstants: "_",
  });
  const { exports } = await WebAssembly.instantiate(module, {
    __moonbit_time_unstable: { now: () => 0n },
  });
  return exports;
})();

const checkExpression = (expression, context, label) => {
  const source = expression.source;
  if (typeof source !== "string" || source.length === 0) {
    fail(`${label}: empty expression source`);
    return;
  }
  const wrapped = `type(${source})`;
  let raw;
  try {
    raw = mbel.eval_checked(wrapped, JSON.stringify(context), "walk");
  } catch (error) {
    fail(`${label}: evaluator threw: ${error.message}`);
    return;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    fail(`${label}: evaluator returned non-JSON: ${raw}`);
    return;
  }
  if (value && typeof value === "object" && "$error" in value) {
    fail(`${label}: ${value.$error}`);
    return;
  }
  if (value === "unknown") {
    fail(`${label}: expression references an unknown or undefined name`);
    return;
  }
  const actual = value;
  const expected = typeName(expression.resultType);
  const numeric = expected === "float" && actual === "int";
  if (expected !== "any" && expected !== actual && !numeric) {
    fail(`${label}: expected ${expected}, got ${actual}`);
  }
};

const checkForm = (form, label, validateFieldUi) => {
  if (!validateAgainst(formId, form, label)) return;

  try {
    const dataAjv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
    addFormats(dataAjv);
    dataAjv.compile(form.jsonSchema);
  } catch (error) {
    fail(`${label}: jsonSchema is not a valid JSON Schema: ${error.message}`);
  }

  const properties = form.jsonSchema.properties ?? {};
  const required = new Set(form.jsonSchema.required ?? []);
  for (const field of required) {
    if (!(field in properties)) fail(`${label}: required field "${field}" is not defined`);
  }

  for (const [field, property] of Object.entries(properties)) {
    const ui = property["x-wf"];
    if (ui === undefined) {
      fail(`${label}: field "${field}" has no x-wf metadata`);
      continue;
    }
    if (!validateFieldUi(ui)) {
      for (const error of validateFieldUi.errors ?? []) {
        fail(`${label}#${field}.x-wf: ${error.instancePath || "/"} ${error.message}`);
      }
      continue;
    }
    const widget = ui.widget;
    if (["select", "multiSelect", "radio"].includes(widget) && !ui.dictCode && !ui.options) {
      fail(`${label}: ${widget} field "${field}" needs dictCode or options`);
    }
    if (widget === "person") {
      const isArray = property.type === "array";
      if (Boolean(ui.person?.multiple) !== isArray) {
        fail(`${label}: person field "${field}" multiple flag must match array/string type`);
      }
    }
    if (["attachment", "image"].includes(widget) && property.type !== "array") {
      fail(`${label}: ${widget} field "${field}" must be an array`);
    }
    if (widget === "formula") {
      if (!ui.formula) fail(`${label}: formula field "${field}" has no expression`);
      else checkExpression(ui.formula, { form: sampleForm(form.jsonSchema) }, `${label}#${field}.formula`);
    }
    if (widget === "detailTable" && !ui.detailTable?.columns) {
      fail(`${label}: detailTable field "${field}" has no columns`);
    }
  }

  const layoutFields = [];
  for (const [index, item] of form.uiSchema.layout.entries()) {
    for (const field of item.fields ?? []) {
      if (!(field in properties)) {
        fail(`${label}: layout[${index}] references unknown field "${field}"`);
      }
      layoutFields.push(field);
    }
  }
  const duplicated = layoutFields.filter((field, i) => layoutFields.indexOf(field) !== i);
  for (const field of new Set(duplicated)) {
    fail(`${label}: field "${field}" appears more than once in the layout`);
  }
  for (const field of required) {
    if (!layoutFields.includes(field) && !properties[field]?.["x-wf"]?.hidden) {
      fail(`${label}: required field "${field}" is missing from the layout`);
    }
  }

  const ruleIds = new Set();
  const context = {
    form: sampleForm(form.jsonSchema),
    applicant: {},
    instance: {},
    current: {},
    vars: {},
    now: 0,
  };
  for (const rule of form.rules ?? []) {
    if (ruleIds.has(rule.id)) fail(`${label}: duplicate rule id "${rule.id}"`);
    ruleIds.add(rule.id);
    const [head, tail] = rule.target.split(".");
    if (!(head in properties)) {
      fail(`${label}: rule "${rule.id}" targets unknown field "${rule.target}"`);
    } else if (tail) {
      const columns = properties[head]?.["x-wf"]?.detailTable?.columns ?? {};
      if (!(tail in columns)) {
        fail(`${label}: rule "${rule.id}" targets unknown column "${rule.target}"`);
      }
    }
    checkExpression(rule.expression, context, `${label}#rule:${rule.id}`);
  }
};

const checkDefinition = (definition, label, formsByRef) => {
  if (!validateAgainst(definitionId, definition, label)) return;

  const formRef = `${definition.form.key}@${definition.form.version}`;
  const form = formsByRef.get(formRef);
  if (!form) {
    fail(`${label}: form ${formRef} is not present in contracts/examples`);
  }

  const nodes = new Map();
  for (const node of definition.nodes) {
    if (nodes.has(node.id)) fail(`${label}: duplicate node id "${node.id}"`);
    nodes.set(node.id, node);
  }

  const starts = definition.nodes.filter((node) => node.type === "start");
  if (starts.length !== 1) fail(`${label}: expected exactly one start node, found ${starts.length}`);
  if (!definition.nodes.some((node) => node.type === "end")) fail(`${label}: no end node`);

  const edgeIds = new Set();
  const incoming = new Map();
  const outgoing = new Map();
  for (const edge of definition.edges) {
    if (edgeIds.has(edge.id)) fail(`${label}: duplicate edge id "${edge.id}"`);
    edgeIds.add(edge.id);
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    if (!source) fail(`${label}: edge "${edge.id}" has unknown source "${edge.source}"`);
    if (!target) fail(`${label}: edge "${edge.id}" has unknown target "${edge.target}"`);
    if (!source || !target) continue;
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge]);
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge]);
    if (source.type !== "condition" && (edge.condition || edge.isDefault)) {
      fail(`${label}: edge "${edge.id}" carries a condition but source "${edge.source}" is not a condition node`);
    }
  }

  const start = starts[0];
  if (start && (incoming.get(start.id) ?? []).length > 0) {
    fail(`${label}: start node must not have incoming edges`);
  }

  for (const node of definition.nodes) {
    const out = outgoing.get(node.id) ?? [];
    const inc = incoming.get(node.id) ?? [];
    if (node.type === "end" && out.length > 0) fail(`${label}: end node "${node.id}" has outgoing edges`);
    if (node.type !== "end" && out.length === 0) fail(`${label}: node "${node.id}" has no outgoing edge`);
    if (node.type === "condition") {
      if (out.length < 2) fail(`${label}: condition node "${node.id}" needs at least two branches`);
      const defaults = out.filter((edge) => edge.isDefault);
      if (defaults.length !== 1) fail(`${label}: condition node "${node.id}" needs exactly one default edge`);
      if (!out.some((edge) => edge.condition)) fail(`${label}: condition node "${node.id}" has no conditional edge`);
    }
    if (node.type === "parallel" && out.length < 2) {
      fail(`${label}: parallel node "${node.id}" needs at least two outgoing edges`);
    }
    if (node.type === "join" && inc.length < 2) {
      fail(`${label}: join node "${node.id}" needs at least two incoming edges`);
    }
    if (node.type === "join" && out.length !== 1) {
      fail(`${label}: join node "${node.id}" must have exactly one outgoing edge`);
    }
    if (node.type === "approval") {
      for (const target of node.config?.rejectTargets ?? []) {
        if (target !== "start" && !nodes.has(target)) {
          fail(`${label}: approval node "${node.id}" rejects to unknown node "${target}"`);
        }
      }
    }
  }

  const reachable = new Set();
  const queue = start ? [start.id] : [];
  while (queue.length) {
    const id = queue.shift();
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const edge of outgoing.get(id) ?? []) queue.push(edge.target);
  }
  for (const node of definition.nodes) {
    if (!reachable.has(node.id)) fail(`${label}: node "${node.id}" is unreachable from start`);
  }

  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) {
      fail(`${label}: graph contains a cycle at node "${id}"`);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const edge of outgoing.get(id) ?? []) visit(edge.target);
    visiting.delete(id);
    visited.add(id);
  };
  if (start) visit(start.id);

  const context = {
    form: form ? sampleForm(form.jsonSchema) : {},
    applicant: { id: "u1" },
    instance: { id: "i1", status: "running" },
    current: { nodeId: "n1" },
    vars: {},
    now: 0,
  };
  for (const key of ["title", "summary"]) {
    const expression = definition.settings?.[key];
    if (expression) checkExpression(expression, context, `${label}#settings.${key}`);
  }
  for (const edge of definition.edges) {
    if (edge.condition) checkExpression(edge.condition, context, `${label}#edge:${edge.id}`);
  }
};

const exampleFiles = await readdir(examplesDir);
const examples = new Map();
for (const file of exampleFiles.filter((name) => name.endsWith(".json"))) {
  examples.set(file, await readJson(new URL(file, examplesDir)));
}

const validateFieldUi = ajv.compile({ $ref: `${formId}#/$defs/fieldUi` });
for (const [file, value] of examples) {
  if (file.startsWith("form-")) {
    checkForm(value, file, validateFieldUi);
  }
}

const formsByRef = new Map();
for (const [file, value] of examples) {
  if (file.startsWith("form-")) formsByRef.set(`${value.key}@${value.version}`, value);
}
for (const [file, value] of examples) {
  if (file.startsWith("definition-")) checkDefinition(value, file, formsByRef);
}

for (const [file, value] of examples) {
  if (file === "expression.json") {
    checkExpression(value, {
      form: { amount: 600001, type: "travel" },
      applicant: {},
      instance: {},
      current: {},
      vars: {},
      now: 0,
    }, file);
  }
  if (file === "functions.json") {
    validateAgainst(`${expressionId}#/$defs/functionsFile`, value, file);
  }
}

if (errors.length) {
  console.error(`contract check failed (${errors.length})`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(
  `contract check: ok (${examples.size} examples, ${Object.keys(schemas).length} schemas, mbel ${mbel ? "loaded" : "missing"})`,
);
