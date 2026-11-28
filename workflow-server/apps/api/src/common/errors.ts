import type { ValidationIssue } from "@workflow/engine";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    readonly issues?: ValidationIssue[],
    readonly headers?: Record<string, string>,
  ) {
    super(message ?? code);
    this.name = "ApiError";
  }

  static unauthenticated(message = "A bearer token is required"): ApiError {
    return new ApiError(401, "UNAUTHENTICATED", message);
  }

  static forbidden(message = "The caller is not allowed to perform this action"): ApiError {
    return new ApiError(403, "FORBIDDEN", message);
  }

  static notFound(message = "Resource not found"): ApiError {
    return new ApiError(404, "NOT_FOUND", message);
  }

  static badRequest(message: string, issues?: ValidationIssue[]): ApiError {
    return new ApiError(400, "VALIDATION_ERROR", message, issues);
  }

  static conflict(code: string, message: string): ApiError {
    return new ApiError(409, code, message);
  }

  static unprocessable(code: string, message: string, issues?: ValidationIssue[]): ApiError {
    return new ApiError(422, code, message, issues);
  }
}
