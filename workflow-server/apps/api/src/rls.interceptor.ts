import {
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from "@nestjs/common";
import { sql } from "kysely";
import { from, lastValueFrom, type Observable } from "rxjs";
import type { Caller } from "./access.service";
import { ConfigService } from "./config";
import { DatabaseService } from "./database.service";

@Injectable()
export class RlsInterceptor implements NestInterceptor {
  constructor(
    private readonly database: DatabaseService,
    private readonly config: ConfigService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.config.rlsEnabled) return next.handle();
    const request = context.switchToHttp().getRequest<{ caller?: Caller }>();
    const caller = request.caller;
    if (!caller) return next.handle();
    return from(this.runInTenant(caller, next));
  }

  private async runInTenant(caller: Caller, next: CallHandler): Promise<unknown> {
    return this.database.rootDb.transaction().execute(async (trx) => {
      await sql`set local role ${sql.raw(this.config.rlsRole)}`.execute(trx);
      await sql`select set_config('app.tenant_id', ${caller.tenantId}, true)`.execute(trx);
      return this.database.runWithDb(trx, () => lastValueFrom(next.handle()));
    });
  }
}
