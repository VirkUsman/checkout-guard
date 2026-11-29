import { Module, RequestMethod, type DynamicModule, type MiddlewareConsumer, type NestModule } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { CONFIG, type Config } from "./config.ts";
import { Db } from "./db.ts";
import { HealthController } from "./health.controller.ts";
import { DomainExceptionFilter } from "./http/exception.filter.ts";
import { IdempotencyMiddleware } from "./idempotency/idempotency.middleware.ts";
import { ProductsController } from "./products/products.controller.ts";
import { RedisService } from "./redis.ts";

@Module({})
export class AppModule implements NestModule {
  static register(cfg: Config): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, ProductsController],
      providers: [
        { provide: CONFIG, useValue: cfg },
        { provide: APP_FILTER, useClass: DomainExceptionFilter },
        Db,
        RedisService,
        IdempotencyMiddleware,
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(IdempotencyMiddleware).forRoutes({ path: "{*path}", method: RequestMethod.ALL });
  }
}
