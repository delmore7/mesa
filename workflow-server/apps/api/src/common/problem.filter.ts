import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ExceptionFilter,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { ApiError } from "./errors";

const DEFAULT_CODES: Record<number, string> = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  412: "PRECONDITION_FAILED",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  422: "UNPROCESSABLE_ENTITY",
  429: "RATE_LIMITED",
  500: "INTERNAL_ERROR",
  503: "SERVICE_UNAVAILABLE",
};

function statusTitle(status: number): string {
  const text = HttpStatus[status];
  if (typeof text !== "string") return "Error";
  return text
    .toLowerCase()
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger("ProblemFilter");

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const reply = context.getResponse<FastifyReply>();
    const request = context.getRequest<{ id?: string }>();
    const requestId = request?.id ?? undefined;

    if (exception instanceof ApiError) {
      const body: Record<string, unknown> = {
        type: `https://workflow.dev/errors/${exception.code.toLowerCase()}`,
        title: statusTitle(exception.status),
        status: exception.status,
        code: exception.code,
        detail: exception.message,
      };
      if (exception.issues?.length) body.errors = exception.issues;
      if (requestId) body.requestId = requestId;
      if (exception.headers) {
        for (const [name, value] of Object.entries(exception.headers)) {
          reply.header(name, value);
        }
      }
      void reply
        .status(exception.status)
        .type("application/problem+json")
        .send(body);
      return;
    }

    if (
      typeof exception === "object" &&
      exception !== null &&
      (exception as { statusCode?: unknown }).statusCode === 429
    ) {
      const record = exception as {
        code?: unknown;
        message?: unknown;
        retryAfter?: unknown;
      };
      const retryAfter =
        typeof record.retryAfter === "number" ? record.retryAfter : undefined;
      if (retryAfter) reply.header("retry-after", String(retryAfter));
      void reply
        .status(429)
        .type("application/problem+json")
        .send({
          type: "https://workflow.dev/errors/rate_limited",
          title: "Too Many Requests",
          status: 429,
          code: "RATE_LIMITED",
          detail:
            typeof record.message === "string"
              ? record.message
              : "Rate limit exceeded",
          ...(retryAfter ? { retryAfter } : {}),
          ...(requestId ? { requestId } : {}),
        });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      let code = DEFAULT_CODES[status] ?? "HTTP_ERROR";
      let detail = exception.message;
      let issues: unknown;
      if (typeof response === "object" && response !== null) {
        const record = response as Record<string, unknown>;
        if (typeof record.code === "string") code = record.code;
        if (typeof record.message === "string") detail = record.message;
        if (Array.isArray(record.message)) detail = record.message.join("; ");
        if (record.errors) issues = record.errors;
      }
      const body: Record<string, unknown> = {
        type: `https://workflow.dev/errors/${code.toLowerCase()}`,
        title: statusTitle(status),
        status,
        code,
        detail,
      };
      if (issues) body.errors = issues;
      if (requestId) body.requestId = requestId;
      void reply.status(status).type("application/problem+json").send(body);
      return;
    }

    this.logger.error(
      exception instanceof Error ? exception.stack ?? exception.message : String(exception),
    );
    void reply.status(500).type("application/problem+json").send({
      type: "https://workflow.dev/errors/internal_error",
      title: "Internal Server Error",
      status: 500,
      code: "INTERNAL_ERROR",
      detail: "An unexpected error occurred",
      ...(requestId ? { requestId } : {}),
    });
  }
}
