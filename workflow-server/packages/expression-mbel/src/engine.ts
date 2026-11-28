import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  normalizeRaw,
  type ExpressionErrorCode,
  type ExpressionEvaluation,
  type ExpressionIssue,
  type ExpressionValidation,
  type ExecutionOptions,
} from "./errors";

interface Pending {
  resolve: (raw: string) => void;
  reject: (issue: ExpressionIssue) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface MbelEngineOptions {
  timeoutMs?: number;
}

export class MbelExpressionEngine {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly timeoutMs: number;

  constructor(options: MbelEngineOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 100;
  }

  async validate(
    source: string,
    context: Record<string, unknown> = {},
    options: ExecutionOptions = {},
  ): Promise<ExpressionValidation> {
    const startedAt = process.hrtime.bigint();
    const errors: ExpressionIssue[] = [];
    const warnings: ExpressionIssue[] = [];
    if (typeof source !== "string" || source.length === 0 || source.length > 8192) {
      errors.push({
        code: "EXPR_SYNTAX",
        message: "source must be a non-empty string of at most 8192 characters",
      });
      return this.validationResult(errors, warnings, null, "unknown", startedAt);
    }
    try {
      const raw = await this.run(
        "validate",
        source,
        context,
        options.functions,
        options.timeoutMs,
      );
      const result = normalizeRaw(raw);
      if (result.error) {
        errors.push(result.error);
        return this.validationResult(errors, warnings, null, "unknown", startedAt);
      }
      const evaluatedRaw = await this.run(
        "evaluate",
        source,
        context,
        options.functions,
        options.timeoutMs,
      );
      const evaluated = normalizeRaw(evaluatedRaw);
      if (evaluated.error) {
        errors.push(evaluated.error);
        return this.validationResult(errors, warnings, null, "unknown", startedAt);
      }
      return this.validationResult(
        errors,
        warnings,
        source,
        result.inferredType ?? "unknown",
        startedAt,
      );
    } catch (error) {
      errors.push(error as ExpressionIssue);
      return this.validationResult(errors, warnings, null, "unknown", startedAt);
    }
  }

  async evaluate(
    source: string,
    context: Record<string, unknown> = {},
    options: ExecutionOptions = {},
  ): Promise<ExpressionEvaluation> {
    const startedAt = process.hrtime.bigint();
    if (typeof source !== "string" || source.length === 0 || source.length > 8192) {
      return {
        type: "undefined",
        errors: [
          {
            code: "EXPR_SYNTAX",
            message: "source must be a non-empty string of at most 8192 characters",
          },
        ],
        elapsedMicros: this.elapsed(startedAt),
      };
    }
    try {
      const raw = await this.run(
        "evaluate",
        source,
        context,
        options.functions,
        options.timeoutMs,
      );
      const result = normalizeRaw(raw);
      if (result.error) {
        return {
          type: "undefined",
          errors: [result.error],
          elapsedMicros: this.elapsed(startedAt),
        };
      }
      return {
        value: result.value,
        type: result.inferredType ?? inferType(result.value),
        errors: [],
        elapsedMicros: this.elapsed(startedAt),
      };
    } catch (error) {
      return {
        type: "undefined",
        errors: [error as ExpressionIssue],
        elapsedMicros: this.elapsed(startedAt),
      };
    }
  }

  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    this.ready = null;
    if (worker) await worker.terminate();
  }

  private async run(
    kind: "validate" | "evaluate",
    source: string,
    context: Record<string, unknown>,
    functions: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<string> {
    await this.ensureWorker();
    const worker = this.worker;
    if (!worker) {
      throw { code: "EXPR_PROTOCOL_ERROR", message: "evaluator worker is unavailable" };
    }
    const id = ++this.sequence;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        void this.restart();
        reject({
          code: "EXPR_TIMEOUT",
          message: `Expression evaluation exceeded ${timeoutMs}ms`,
        });
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({
        id,
        kind,
        source,
        context: JSON.stringify(context ?? {}),
        ...(functions === undefined ? {} : { functions: JSON.stringify(functions) }),
      });
    });
  }

  private ensureWorker(): Promise<void> {
    if (this.worker && this.ready) return this.ready;
    const worker = new Worker(join(__dirname, "worker.js"));
    this.worker = worker;
    this.ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const onMessage = (message: {
        ready?: boolean;
        fatal?: string;
        id?: number;
        raw?: string;
        thrown?: string;
      }) => {
        if (message.ready) {
          settled = true;
          resolve();
          return;
        }
        if (message.fatal) {
          if (!settled) reject({ code: "EXPR_PROTOCOL_ERROR", message: message.fatal });
          return;
        }
        if (typeof message.id !== "number") return;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.thrown) {
          pending.reject({ code: "EXPR_PROTOCOL_ERROR", message: message.thrown });
        } else {
          pending.resolve(message.raw ?? "");
        }
      };
      worker.on("message", onMessage);
      worker.once("error", (error) => {
        reject({ code: "EXPR_PROTOCOL_ERROR", message: error.message });
      });
      worker.once("exit", (code) => {
        if (code !== 0) {
          for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject({
              code: "EXPR_PROTOCOL_ERROR",
              message: `evaluator worker exited with code ${code}`,
            });
          }
          this.pending.clear();
          this.worker = null;
          this.ready = null;
        }
      });
    });
    return this.ready;
  }

  private async restart(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    this.ready = null;
    if (worker) await worker.terminate();
  }

  private validationResult(
    errors: ExpressionIssue[],
    warnings: ExpressionIssue[],
    normalizedSource: string | null,
    inferredType: string,
    startedAt: bigint,
  ): ExpressionValidation {
    return {
      valid: errors.length === 0,
      inferredType,
      errors,
      warnings,
      normalizedSource,
      elapsedMicros: this.elapsed(startedAt),
    };
  }

  private elapsed(startedAt: bigint): number {
    return Number((process.hrtime.bigint() - startedAt) / 1000n);
  }
}

function inferType(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "map";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "string") return "string";
  return "undefined";
}
