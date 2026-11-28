import type { Problem } from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problem?: Problem;

  constructor(status: number, code: string, message: string, problem?: Problem) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.problem = problem;
  }

  get isNetworkError(): boolean {
    return this.status === 0;
  }
}

export function problemMessage(problem: Problem | undefined, fallback: string): string {
  if (!problem) return fallback;
  if (problem.errors?.length) return problem.errors[0]?.message ?? problem.detail ?? fallback;
  return problem.detail ?? problem.title ?? fallback;
}
