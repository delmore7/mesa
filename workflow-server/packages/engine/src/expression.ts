import type { Expression, ExpressionContext } from "./types";

export type ExpressionErrorCode =
  | "EXPR_SYNTAX"
  | "EXPR_UNKNOWN_NAME"
  | "EXPR_TYPE_ERROR"
  | "EXPR_UNDEFINED_VALUE"
  | "EXPR_NON_FINITE"
  | "EXPR_BUDGET_EXCEEDED"
  | "EXPR_PROTOCOL_ERROR";

export class ExpressionError extends Error {
  constructor(
    readonly code: ExpressionErrorCode,
    message: string,
    readonly position = 0,
  ) {
    super(message);
    this.name = "ExpressionError";
  }
}

type TokenKind = "number" | "string" | "identifier" | "operator" | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  position: number;
}

type Node =
  | { type: "literal"; value: unknown }
  | { type: "name"; path: string[] }
  | { type: "unary"; op: string; operand: Node }
  | { type: "binary"; op: string; left: Node; right: Node }
  | { type: "ternary"; condition: Node; then: Node; otherwise: Node }
  | { type: "call"; name: string; receiver: Node | null; args: Node[] };

const OPERATORS = [
  "?",
  ":",
  ",",
  "||",
  "&&",
  "==",
  "!=",
  ">=",
  "<=",
  ">",
  "<",
  "+",
  "-",
  "*",
  "/",
  "%",
  "!",
  "(",
  ")",
];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const start = i;
      while (i < source.length && /[0-9]/.test(source[i])) i += 1;
      if (source[i] === ".") {
        i += 1;
        while (i < source.length && /[0-9]/.test(source[i])) i += 1;
      }
      if (source[i] === "e" || source[i] === "E") {
        i += 1;
        if (source[i] === "+" || source[i] === "-") i += 1;
        while (i < source.length && /[0-9]/.test(source[i])) i += 1;
      }
      tokens.push({ kind: "number", value: source.slice(start, i), position: start });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = "";
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === "\\") {
          const next = source[i + 1];
          if (next === undefined) break;
          const escapes: Record<string, string> = {
            n: "\n",
            r: "\r",
            t: "\t",
            "\\": "\\",
            '"': '"',
            "'": "'",
          };
          value += escapes[next] ?? next;
          i += 2;
          continue;
        }
        if (current === quote) {
          closed = true;
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      if (!closed) throw new ExpressionError("EXPR_SYNTAX", "Unterminated string literal", start);
      tokens.push({ kind: "string", value, position: start });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < source.length && /[A-Za-z0-9_.]/.test(source[i])) i += 1;
      tokens.push({ kind: "identifier", value: source.slice(start, i), position: start });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (OPERATORS.includes(two)) {
      tokens.push({ kind: "operator", value: two, position: i });
      i += 2;
      continue;
    }
    if (OPERATORS.includes(ch)) {
      tokens.push({ kind: "operator", value: ch, position: i });
      i += 1;
      continue;
    }
    throw new ExpressionError("EXPR_SYNTAX", `Unexpected character '${ch}'`, i);
  }
  tokens.push({ kind: "eof", value: "", position: source.length });
  return tokens;
}

const PRECEDENCE: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  ">": 4,
  ">=": 4,
  "<": 4,
  "<=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};

class Parser {
  private index = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly source: string,
  ) {}

  parse(): Node {
    const node = this.parseTernary();
    if (this.peek().kind !== "eof") {
      throw new ExpressionError(
        "EXPR_SYNTAX",
        `Unexpected token '${this.peek().value}'`,
        this.peek().position,
      );
    }
    return node;
  }

  private parseTernary(): Node {
    const condition = this.parseBinary(0);
    const question = this.peek();
    if (question.kind === "operator" && question.value === "?") {
      this.next();
      const then = this.parseTernary();
      const colon = this.next();
      if (colon.kind !== "operator" || colon.value !== ":") {
        throw new ExpressionError("EXPR_SYNTAX", "Ternary requires ':'", colon.position);
      }
      const otherwise = this.parseTernary();
      return { type: "ternary", condition, then, otherwise };
    }
    return condition;
  }

  private peek(): Token {
    return this.tokens[this.index] ?? { kind: "eof", value: "", position: this.source.length };
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private parseBinary(minPrecedence: number): Node {
    let left = this.parseUnary();
    while (true) {
      const token = this.peek();
      if (token.kind !== "operator") break;
      const precedence = PRECEDENCE[token.value];
      if (precedence === undefined || precedence < minPrecedence) break;
      this.next();
      const right = this.parseBinary(precedence + 1);
      left = { type: "binary", op: token.value, left, right };
    }
    return left;
  }

  private parseUnary(): Node {
    const token = this.peek();
    if (token.kind === "operator" && (token.value === "!" || token.value === "-")) {
      this.next();
      return { type: "unary", op: token.value, operand: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Node {
    const token = this.next();
    if (token.kind === "number") {
      const value = Number(token.value);
      if (!Number.isFinite(value)) {
        throw new ExpressionError("EXPR_NON_FINITE", "Numeric literal is not finite", token.position);
      }
      return { type: "literal", value };
    }
    if (token.kind === "string") {
      return { type: "literal", value: token.value };
    }
    if (token.kind === "identifier") {
      if (token.value === "true") return { type: "literal", value: true };
      if (token.value === "false") return { type: "literal", value: false };
      if (token.value === "null") return { type: "literal", value: null };
      const segments = token.value.split(".");
      const next = this.peek();
      if (next.kind === "operator" && next.value === "(") {
        this.next();
        const args: Node[] = [];
        const closingCandidate = this.peek();
        if (!(closingCandidate.kind === "operator" && closingCandidate.value === ")")) {
          args.push(this.parseTernary());
          while (this.peek().kind === "operator" && this.peek().value === ",") {
            this.next();
            args.push(this.parseTernary());
          }
        }
        const closing = this.next();
        if (closing.kind !== "operator" || closing.value !== ")") {
          throw new ExpressionError("EXPR_SYNTAX", "Missing closing parenthesis", closing.position);
        }
        if (segments.length === 1) {
          return { type: "call", name: segments[0], receiver: null, args };
        }
        // 方法调用：form.text.startsWith("x") —— 接收者为去掉方法名的路径。
        const methodName = segments[segments.length - 1];
        return {
          type: "call",
          name: methodName,
          receiver: { type: "name", path: segments.slice(0, -1) },
          args,
        };
      }
      return { type: "name", path: segments };
    }
    if (token.kind === "operator" && token.value === "(") {
      const node = this.parseBinary(0);
      const closing = this.next();
      if (closing.kind !== "operator" || closing.value !== ")") {
        throw new ExpressionError("EXPR_SYNTAX", "Missing closing parenthesis", closing.position);
      }
      return node;
    }
    throw new ExpressionError(
      "EXPR_SYNTAX",
      token.kind === "eof" ? "Unexpected end of expression" : `Unexpected token '${token.value}'`,
      token.position,
    );
  }
}

const CONTEXT_ROOTS = new Set(["form", "vars", "initiator", "instance", "node"]);

function resolveName(path: string[], context: ExpressionContext): unknown {
  const root = path[0];
  if (!CONTEXT_ROOTS.has(root)) {
    throw new ExpressionError("EXPR_UNKNOWN_NAME", `Unknown name '${root}'`);
  }
  let current: unknown = context[root];
  for (const segment of path.slice(1)) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function compare(op: string, left: unknown, right: unknown): boolean {
  if (op === "==") return looseEqual(left, right);
  if (op === "!=") return !looseEqual(left, right);
  if (left === undefined || left === null || right === undefined || right === null) return false;
  if (typeof left === "number" && typeof right === "number") {
    return op === ">" ? left > right : op === ">=" ? left >= right : op === "<" ? left < right : left <= right;
  }
  if (typeof left === "string" && typeof right === "string") {
    return op === ">" ? left > right : op === ">=" ? left >= right : op === "<" ? left < right : left <= right;
  }
  return false;
}

function looseEqual(left: unknown, right: unknown): boolean {
  if ((left === null || left === undefined) && (right === null || right === undefined)) return true;
  return left === right;
}

/** 与前端 form-runtime 同步求值器共享的内置函数集（纯函数、无宿主访问）。 */
export const BUILTIN_FUNCTIONS: Record<string, (args: unknown[]) => unknown> = {
  len: (args) => {
    const value = args[0];
    if (typeof value === "string" || Array.isArray(value)) return value.length;
    if (value === null || value === undefined) return 0;
    return String(value).length;
  },
  size: (args) => {
    const value = args[0];
    if (typeof value === "string" || Array.isArray(value)) return value.length;
    if (value && typeof value === "object") return Object.keys(value).length;
    return 0;
  },
  contains: (args) => String(args[0] ?? "").includes(String(args[1] ?? "")),
  includes: (args) => {
    const value = args[0];
    if (Array.isArray(value)) return value.some((item) => item === args[1]);
    if (typeof value === "string") return value.includes(String(args[1] ?? ""));
    return false;
  },
  startsWith: (args) => String(args[0] ?? "").startsWith(String(args[1] ?? "")),
  endsWith: (args) => String(args[0] ?? "").endsWith(String(args[1] ?? "")),
  upper: (args) => String(args[0] ?? "").toUpperCase(),
  lower: (args) => String(args[0] ?? "").toLowerCase(),
  trim: (args) => String(args[0] ?? "").trim(),
  substring: (args) => {
    const text = String(args[0] ?? "");
    const start = Number(args[1] ?? 0);
    const end = args[2] === undefined ? undefined : Number(args[2]);
    return text.slice(start, end);
  },
  replace: (args) => String(args[0] ?? "").split(String(args[1] ?? "")).join(String(args[2] ?? "")),
  split: (args) => String(args[0] ?? "").split(String(args[1] ?? "")),
  concat: (args) => args.map((item) => String(item ?? "")).join(""),
  join: (args) => (Array.isArray(args[0]) ? args[0].map((item) => String(item ?? "")).join(String(args[1] ?? ",")) : String(args[0] ?? "")),
  abs: (args) => Math.abs(Number(args[0] ?? 0)),
  min: (args) => Math.min(...args.map((item) => Number(item ?? 0))),
  max: (args) => Math.max(...args.map((item) => Number(item ?? 0))),
  round: (args) => Math.round(Number(args[0] ?? 0)),
  floor: (args) => Math.floor(Number(args[0] ?? 0)),
  ceil: (args) => Math.ceil(Number(args[0] ?? 0)),
  pow: (args) => Math.pow(Number(args[0] ?? 0), Number(args[1] ?? 0)),
  sqrt: (args) => Math.sqrt(Math.max(0, Number(args[0] ?? 0))),
  if: (args) => (truthy(args[0]) ? args[1] : args[2]),
};

interface FunctionDefinition {
  name: string;
  params?: string[];
  body: string;
}

const definitionCache = new Map<string, Node>();

function compileDefinitionBody(body: string): Node {
  const cached = definitionCache.get(body);
  if (cached) return cached;
  const tokens = tokenize(body);
  const node = new Parser(tokens, body).parse();
  if (definitionCache.size > 256) definitionCache.clear();
  definitionCache.set(body, node);
  return node;
}

function userFunctions(context: ExpressionContext): Record<string, unknown> {
  const value = (context as { functions?: unknown }).functions;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function callFunction(
  name: string,
  receiver: Node | null,
  args: Node[],
  context: ExpressionContext,
): unknown {
  const builtin = BUILTIN_FUNCTIONS[name];
  if (receiver !== null && !builtin) {
    throw new ExpressionError("EXPR_UNKNOWN_NAME", `Unknown method '${name}'`);
  }
  if (builtin) {
    const evaluated = receiver !== null
      ? [evaluateNode(receiver, context), ...args.map((arg) => evaluateNode(arg, context))]
      : args.map((arg) => evaluateNode(arg, context));
    return builtin(evaluated);
  }
  const provided = userFunctions(context)[name];
  if (typeof provided === "function") {
    const evaluated = args.map((arg) => evaluateNode(arg, context));
    return (provided as (...items: unknown[]) => unknown)(...evaluated);
  }
  // 契约函数文件形态：{ name, params, body }。
  if (provided && typeof provided === "object") {
    const definition = provided as Partial<FunctionDefinition>;
    if (typeof definition.body === "string") {
      const scope: Record<string, unknown> = { ...context };
      const params = definition.params ?? [];
      const evaluated = args.map((arg) => evaluateNode(arg, context));
      params.forEach((param, index) => {
        scope[param] = evaluated[index];
      });
      const nested: ExpressionContext = { ...scope, functions: userFunctions(context) };
      return evaluateNode(compileDefinitionBody(definition.body), nested);
    }
  }
  throw new ExpressionError("EXPR_UNKNOWN_NAME", `Unknown function '${name}'`);
}

function evaluateNode(node: Node, context: ExpressionContext): unknown {
  switch (node.type) {
    case "literal":
      return node.value;
    case "call":
      return callFunction(node.name, node.receiver, node.args, context);
    case "ternary":
      return truthy(evaluateNode(node.condition, context))
        ? evaluateNode(node.then, context)
        : evaluateNode(node.otherwise, context);
    case "name":
      return resolveName(node.path, context);
    case "unary": {
      const value = evaluateNode(node.operand, context);
      if (node.op === "!") return !truthy(value);
      if (typeof value !== "number") {
        throw new ExpressionError("EXPR_TYPE_ERROR", "Unary '-' requires a number");
      }
      return -value;
    }
    case "binary": {
      if (node.op === "&&") {
        return truthy(evaluateNode(node.left, context)) && truthy(evaluateNode(node.right, context));
      }
      if (node.op === "||") {
        return truthy(evaluateNode(node.left, context)) || truthy(evaluateNode(node.right, context));
      }
      const left = evaluateNode(node.left, context);
      const right = evaluateNode(node.right, context);
      if (["==", "!=", ">", ">=", "<", "<="].includes(node.op)) {
        return compare(node.op, left, right);
      }
      if (node.op === "+") {
        if (typeof left === "string" || typeof right === "string") {
          return String(left ?? "") + String(right ?? "");
        }
      }
      const [leftNumber, rightNumber] = numbers(left, right, node.op);
      if ((node.op === "/" || node.op === "%") && rightNumber === 0) {
        throw new ExpressionError("EXPR_NON_FINITE", "Division by zero");
      }
      if (node.op === "+") return leftNumber + rightNumber;
      if (node.op === "-") return leftNumber - rightNumber;
      if (node.op === "*") return leftNumber * rightNumber;
      if (node.op === "/") return leftNumber / rightNumber;
      return leftNumber % rightNumber;
    }
  }
}

function numbers(left: unknown, right: unknown, op: string): [number, number] {
  if (typeof left !== "number" || typeof right !== "number") {
    throw new ExpressionError("EXPR_TYPE_ERROR", `Operator '${op}' requires numbers`);
  }
  return [left, right];
}

const cache = new Map<string, Node>();

export function compileExpression(source: string): Node {
  const cached = cache.get(source);
  if (cached) return cached;
  const tokens = tokenize(source);
  const ast = new Parser(tokens, source).parse();
  cache.set(source, ast);
  return ast;
}

export function evaluateExpression(
  expression: Expression | string,
  context: ExpressionContext = {},
): unknown {
  const source = typeof expression === "string" ? expression : expression.source;
  return evaluateNode(compileExpression(source), context);
}

export function evaluateBoolean(
  expression: Expression | string,
  context: ExpressionContext = {},
): boolean {
  return truthy(evaluateExpression(expression, context));
}

export function expressionProblems(source: string): ExpressionError[] {
  try {
    compileExpression(source);
    return [];
  } catch (error) {
    return [error instanceof ExpressionError ? error : new ExpressionError("EXPR_SYNTAX", String(error))];
  }
}
