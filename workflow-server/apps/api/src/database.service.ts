import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { createDatabase, type Database } from "@workflow/persistence";
import type { Kysely, Transaction } from "kysely";
import { AsyncLocalStorage } from "node:async_hooks";
import { ConfigService } from "./config";

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly root: Kysely<Database>;
  private readonly context = new AsyncLocalStorage<{
    db: Kysely<Database> | Transaction<Database>;
  }>();

  constructor(config: ConfigService) {
    this.root = createDatabase({
      connectionString: config.databaseUrl,
      applicationName: "workflow-api",
      maxConnections: config.dbPoolMax,
      idleTimeoutMs: config.dbIdleTimeoutMs,
      connectionTimeoutMs: config.dbConnectTimeoutMs,
    });
  }

  /** Root connection; bypasses the request-scoped RLS transaction. */
  get rootDb(): Kysely<Database> {
    return this.root;
  }

  get db(): Kysely<Database> {
    return (this.context.getStore()?.db as Kysely<Database> | undefined) ?? this.root;
  }

  async transaction<T>(
    fn: (trx: Transaction<Database>) => Promise<T>,
  ): Promise<T> {
    const current = this.context.getStore()?.db as
      | (Kysely<Database> & { isTransaction?: boolean })
      | undefined;
    if (current?.isTransaction) {
      return fn(current as unknown as Transaction<Database>);
    }
    return this.root.transaction().execute(fn);
  }

  runWithDb<T>(
    db: Kysely<Database> | Transaction<Database>,
    fn: () => T,
  ): T {
    return this.context.run({ db }, fn);
  }

  async onModuleDestroy(): Promise<void> {
    await this.root.destroy();
  }
}
