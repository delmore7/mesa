import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { MbelExpressionEngine } from "@workflow/expression-mbel";

@Injectable()
export class ExpressionsService implements OnModuleDestroy {
  private readonly engine = new MbelExpressionEngine({
    timeoutMs: Number(process.env.MBEL_TIMEOUT_MS ?? 100),
  });

  validate(
    source: string,
    context: Record<string, unknown>,
    functions?: unknown,
  ) {
    return this.engine.validate(source, context, functions === undefined ? {} : { functions });
  }

  evaluate(
    source: string,
    context: Record<string, unknown>,
    functions?: unknown,
  ) {
    return this.engine.evaluate(source, context, functions === undefined ? {} : { functions });
  }

  async onModuleDestroy(): Promise<void> {
    await this.engine.close();
  }
}
