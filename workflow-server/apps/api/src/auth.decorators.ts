import { SetMetadata, createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Caller } from "./access.service";
import { ApiError } from "./common/errors";

export const IS_PUBLIC = "workflow:isPublic";

export const Public = () => SetMetadata(IS_PUBLIC, true);

export const CurrentCaller = createParamDecorator(
  (_data: unknown, context: ExecutionContext): Caller => {
    const request = context.switchToHttp().getRequest<FastifyRequest & { caller?: Caller }>();
    if (!request.caller) throw ApiError.unauthenticated();
    return request.caller;
  },
);
