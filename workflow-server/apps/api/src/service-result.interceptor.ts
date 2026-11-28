import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { map, type Observable } from "rxjs";
import type { ServiceResult } from "./instances.service";

@Injectable()
export class ServiceResultInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((value: unknown) => {
        if (
          value !== null &&
          typeof value === "object" &&
          "status" in value &&
          "body" in value &&
          typeof (value as ServiceResult).status === "number"
        ) {
          const result = value as ServiceResult;
          const reply = context.switchToHttp().getResponse<FastifyReply>();
          for (const [name, headerValue] of Object.entries(result.headers ?? {})) {
            reply.header(name, headerValue);
          }
          reply.status(result.status);
          return result.body;
        }
        return value;
      }),
    );
  }
}
