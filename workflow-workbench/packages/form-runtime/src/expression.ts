/**
 * Safe comparison-expression evaluator.
 *
 * The P0 renderer supports the common "form.amount > 500000" shape with
 * boolean composition and arithmetic. It is a hand-written tokenizer and
 * recursive-descent parser: no eval, no new Function, no host globals.
 *
 * Production rule evaluation stays server-side (MBEL). This evaluator only
 * provides immediate UX feedback and can be replaced through RuleEvaluator.
 */

import type { RuleExpression } from "./types.ts";

export class ExpressionError extends Error {
  readonly position: number;

  constructor(message: string, position = 0) {
    super(message);
    this.name = "ExpressionError";
    this.position = position;
  }
}

export type ExpressionValue = string | number | boolean | null | undefined;

export interface ExpressionContext {
  form: Record<string, unknown>;
  applicant?: Record<string, unknown>;
  instance?: Record<string, unknown>;
  current?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RuleEvaluator {
  evaluate(expression: RuleExpression, context: ExpressionContext): unknown;
}

type TokenKind =
  | "number"
  | "string"
  | "identifier"
  | "operator"
  | "boolean"
  | "null"
  | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  position: number;
}

type Node =
  | { type: "literal"; value: ExpressionValue }
  | { type: "path"; root: string; path: string[] }
  | { type: "unary"; operator: "!" | "-"; argument: Node }
  | { type: "binary"; operator: string; left: Node; right: Node }
  | { type: "ternary"; condition: Node; then: Node; otherwise: Node }
  | { type: "call"; name: string; receiver: Node | null; args: Node[] };

const OPERATORS = [
  "?",
  ":",
  ",",
  "===",
  "!==",
  "==",
  "!=",
  ">=",
  "<=",
  "&&",
  "||",
  ">",
  "<",
  "+",
  "-",
  "*",
  "/",
  "%",
  "!",
  ".",
  "(",
  ")",
];

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < source.length) {
    const char = source[index];
    if (char === undefined) break;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (char === '"' || char === "'") {
      const quote = char;
      const start = index;
      let value = "";
      index += 1;
      let closed = false;
      while (index < source.length) {
        const next = source[index];
        if (next === "\\") {
          const escaped = source[index + 1];
          if (escaped === undefined) {
            throw new ExpressionError("字符串转义不完整", index);
          }
          value += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped;
          index += 2;
          continue;
        }
        if (next === quote) {
          index += 1;
          closed = true;
          break;
        }
        value += next;
        index += 1;
      }
      if (!closed) throw new ExpressionError("字符串缺少结束引号", start);
      tokens.push({ kind: "string", value, position: start });
      continue;
    }

    if (/\d/.test(char) || (char === "." && /\d/.test(source[index + 1] ?? ""))) {
      const start = index;
      while (index < source.length && /[\d.]/.test(source[index] ?? "")) index += 1;
      if (source[index] === "e" || source[index] === "E") {
        index += 1;
        if (source[index] === "+" || source[index] === "-") index += 1;
        while (index < source.length && /\d/.test(source[index] ?? "")) index += 1;
      }
      const value = source.slice(start, index);
      if (!/^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) {
        throw new ExpressionError(`无效的数字字面量：${value}`, start);
      }
      tokens.push({ kind: "number", value, position: start });
      continue;
    }

    if (/[A-Za-z_$]/.test(char)) {
      const match = source.slice(index).match(IDENTIFIER);
      if (!match) throw new ExpressionError("无效的标识符", index);
      const value = match[0];
      if (value === "true" || value === "false") {
        tokens.push({ kind: "boolean", value, position: index });
      } else if (value === "null") {
        tokens.push({ kind: "null", value, position: index });
      } else {
        tokens.push({ kind: "identifier", value, position: index });
      }
      index += value.length;
      continue;
    }

    const operator = OPERATORS.find((candidate) => source.startsWith(candidate, index));
    if (operator) {
      tokens.push({ kind: "operator", value: operator, position: index });
      index += operator.length;
      continue;
    }

    throw new ExpressionError(`不支持的字符：${char}`, index);
  }

  tokens.push({ kind: "eof", value: "", position: source.length });
  return tokens;
}

class Parser {
  private readonly tokens: Token[];
  private index = 0;

  constructor(source: string) {
    this.tokens = tokenize(source);
  }

  parse(): Node {
    const node = this.parseTernary();
    const token = this.peek();
    if (token.kind !== "eof") {
      throw new ExpressionError(`多余的表达式片段：${token.value}`, token.position);
    }
    return node;
  }

  private parseTernary(): Node {
    const condition = this.parseOr();
    if (this.matchOperator("?")) {
      const then = this.parseTernary();
      this.eat(":");
      const otherwise = this.parseTernary();
      return { type: "ternary", condition, then, otherwise };
    }
    return condition;
  }

  private peek(offset = 0): Token {
    const token = this.tokens[Math.min(this.index + offset, this.tokens.length - 1)];
    return token ?? { kind: "eof", value: "", position: 0 };
  }

  private eat(value?: string): Token {
    const token = this.peek();
    if (value !== undefined && token.value !== value) {
      throw new ExpressionError(`期望 “${value}”，实际为 “${token.value || "结束"}”`, token.position);
    }
    this.index += 1;
    return token;
  }

  private isOperator(value: string): boolean {
    const token = this.peek();
    return token.kind === "operator" && token.value === value;
  }

  private matchOperator(value: string): boolean {
    if (this.isOperator(value)) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private parseOr(): Node {
    let left = this.parseAnd();
    while (this.isOperator("||")) {
      this.eat();
      left = { type: "binary", operator: "||", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): Node {
    let left = this.parseEquality();
    while (this.isOperator("&&")) {
      this.eat();
      left = { type: "binary", operator: "&&", left, right: this.parseEquality() };
    }
    return left;
  }

  private parseEquality(): Node {
    let left = this.parseComparison();
    while (this.isOperator("==") || this.isOperator("!=") || this.isOperator("===") || this.isOperator("!==")) {
      const operator = this.eat().value;
      left = { type: "binary", operator, left, right: this.parseComparison() };
    }
    return left;
  }

  private parseComparison(): Node {
    let left = this.parseAdditive();
    while (this.isOperator(">") || this.isOperator(">=") || this.isOperator("<") || this.isOperator("<=")) {
      const operator = this.eat().value;
      left = { type: "binary", operator, left, right: this.parseAdditive() };
    }
    return left;
  }

  private parseAdditive(): Node {
    let left = this.parseMultiplicative();
    while (this.isOperator("+") || this.isOperator("-")) {
      const operator = this.eat().value;
      left = { type: "binary", operator, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): Node {
    let left = this.parseUnary();
    while (this.isOperator("*") || this.isOperator("/") || this.isOperator("%")) {
      const operator = this.eat().value;
      left = { type: "binary", operator, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Node {
    const token = this.peek();
    if (this.isOperator("!") || this.isOperator("-")) {
      this.eat();
      return { type: "unary", operator: token.value as "!" | "-", argument: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Node {
    const token = this.peek();
    if (token.kind === "number") {
      this.eat();
      return { type: "literal", value: Number(token.value) };
    }
    if (token.kind === "string") {
      this.eat();
      return { type: "literal", value: token.value };
    }
    if (token.kind === "boolean") {
      this.eat();
      return { type: "literal", value: token.value === "true" };
    }
    if (token.kind === "null") {
      this.eat();
      return { type: "literal", value: null };
    }
    if (token.kind === "identifier") {
      this.eat();
      // 自由函数调用：name(args…)
      if (this.isOperator("(")) {
        this.eat("(");
        const args: Node[] = [];
        if (!this.isOperator(")")) {
          args.push(this.parseTernary());
          while (this.matchOperator(",")) args.push(this.parseTernary());
        }
        this.eat(")");
        return { type: "call", name: token.value, receiver: null, args };
      }
      const segments = [token.value];
      let receiver: Node | null = null;
      while (this.isOperator(".")) {
        this.eat(".");
        const next = this.peek();
        if (next.kind !== "identifier") {
          throw new ExpressionError("属性访问需要字段名", next.position);
        }
        segments.push(next.value);
        this.eat();
        // 方法调用：expr.method(args…) —— method 并入路径后整体成为接收者。
        if (this.isOperator("(")) {
          this.eat("(");
          const args: Node[] = [];
          if (!this.isOperator(")")) {
            args.push(this.parseTernary());
            while (this.matchOperator(",")) args.push(this.parseTernary());
          }
          this.eat(")");
          const methodName = segments[segments.length - 1] ?? "";
          const receiverSegments = segments.slice(0, -1);
          const root = receiverSegments[0] ?? "";
          const path = receiverSegments.slice(1);
          receiver = { type: "path", root, path };
          return { type: "call", name: methodName, receiver, args };
        }
      }
      if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
        throw new ExpressionError("不允许访问原型属性", token.position);
      }
      const root = segments[0] ?? "";
      const path = segments.slice(1);
      return { type: "path", root, path };
    }
    if (this.matchOperator("(")) {
      const node = this.parseOr();
      this.eat(")");
      return node;
    }
    throw new ExpressionError(
      token.kind === "eof" ? "表达式不完整" : `无法解析 “${token.value}”`,
      token.position,
    );
  }
}

function readPath(node: Extract<Node, { type: "path" }>, context: ExpressionContext): unknown {
  let value: unknown = context[node.root];
  for (const segment of node.path) {
    if (value === null || value === undefined || typeof value !== "object") return undefined;
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function toComparable(value: unknown): string | number | boolean | null {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function compare(operator: string, left: unknown, right: unknown): boolean {
  const a = toComparable(left);
  const b = toComparable(right);
  switch (operator) {
    case "==":
    case "===":
      return a === b;
    case "!=":
    case "!==":
      return a !== b;
    case ">":
      return a !== null && b !== null && a > b;
    case ">=":
      return a !== null && b !== null && a >= b;
    case "<":
      return a !== null && b !== null && a < b;
    case "<=":
      return a !== null && b !== null && a <= b;
    default:
      return false;
  }
}

/** 与服务端 engine 同步求值器共享的内置函数集（纯函数、无宿主访问）。 */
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

const DEFINITION_CACHE = new Map<string, Node>();

function compileDefinitionBody(body: string): Node {
  const cached = DEFINITION_CACHE.get(body);
  if (cached) return cached;
  const node = new Parser(body).parse();
  if (DEFINITION_CACHE.size > 256) DEFINITION_CACHE.clear();
  DEFINITION_CACHE.set(body, node);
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
    throw new ExpressionError(`未知的方法：${name}`);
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
  // 契约函数文件形态：{ name, params, body } —— body 用同一语法编译。
  if (provided && typeof provided === "object") {
    const definition = provided as Partial<FunctionDefinition>;
    if (typeof definition.body === "string") {
      const scope: Record<string, unknown> = { ...context };
      const params = definition.params ?? [];
      const evaluated = args.map((arg) => evaluateNode(arg, context));
      params.forEach((param, index) => {
        scope[param] = evaluated[index];
      });
      const nested = { ...scope, functions: userFunctions(context) } as unknown as ExpressionContext;
      return evaluateNode(compileDefinitionBody(definition.body), nested);
    }
  }
  throw new ExpressionError(`未知函数：${name}`);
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
    case "path":
      return readPath(node, context);
    case "unary": {
      const value = evaluateNode(node.argument, context);
      return node.operator === "!" ? !truthy(value) : -Number(value ?? 0);
    }
    case "binary": {
      if (node.operator === "&&") {
        const left = evaluateNode(node.left, context);
        return truthy(left) ? truthy(evaluateNode(node.right, context)) : false;
      }
      if (node.operator === "||") {
        const left = evaluateNode(node.left, context);
        return truthy(left) ? true : truthy(evaluateNode(node.right, context));
      }
      const left = evaluateNode(node.left, context);
      const right = evaluateNode(node.right, context);
      if ([">", ">=", "<", "<=", "==", "!=", "===", "!=="].includes(node.operator)) {
        return compare(node.operator, left, right);
      }
      const a = Number(left ?? 0);
      const b = Number(right ?? 0);
      switch (node.operator) {
        case "+":
          return typeof left === "string" || typeof right === "string"
            ? `${left ?? ""}${right ?? ""}`
            : a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
        case "/":
          if (b === 0) throw new ExpressionError("除数为零");
          return a / b;
        case "%":
          if (b === 0) throw new ExpressionError("除数为零");
          return a % b;
        default:
          throw new ExpressionError(`不支持的运算符：${node.operator}`);
      }
    }
  }
}

/** Parse once and return a reusable predicate. */
export function compileExpression(
  source: string,
): (context: ExpressionContext) => ExpressionValue | unknown {
  if (typeof source !== "string" || source.trim() === "") {
    throw new ExpressionError("表达式为空");
  }
  if (source.length > 8192) {
    throw new ExpressionError("表达式超过 8192 字符");
  }
  const ast = new Parser(source).parse();
  return (context) => evaluateNode(ast, context);
}

/** Evaluate a contract expression object against a read-only context. */
export function evaluateExpression(
  expression: RuleExpression,
  context: ExpressionContext,
): unknown {
  return compileExpression(expression.source)(context);
}

/** Default evaluator used by the renderer. Never executes host code. */
export const safeRuleEvaluator: RuleEvaluator = {
  evaluate(expression, context) {
    return evaluateExpression(expression, context);
  },
};

/** Convenience helper for boolean rule expressions. */
export function evaluateCondition(
  expression: RuleExpression,
  context: ExpressionContext,
  evaluator: RuleEvaluator = safeRuleEvaluator,
): boolean {
  return Boolean(evaluator.evaluate(expression, context));
}
