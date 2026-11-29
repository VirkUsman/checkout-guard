import { Module, RequestMethod, type DynamicModule, type MiddlewareConsumer, type NestModule } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { CartsController } from "./carts/carts.controller.ts";
import { CartsService } from "./carts/carts.service.ts";
import { CONFIG, type Config } from "./config.ts";
import { Db } from "./db.ts";
import { HealthController } from "./health.controller.ts";
import { DomainExceptionFilter } from "./http/exception.filter.ts";
import { IdempotencyMiddleware } from "./idempotency/idempotency.middleware.ts";
import { ExpiryWorker } from "./inventory/expiry.worker.ts";
import { reserveStrategyProvider } from "./inventory/strategy.provider.ts";
import { OrdersController } from "./orders/orders.controller.ts";
import { OrdersService } from "./orders/orders.service.ts";
import { ProductsController } from "./products/products.controller.ts";
import { RedisService } from "./redis.ts";
import { WebhookWorker } from "./webhooks/webhook.worker.ts";
import { WebhooksController } from "./webhooks/webhooks.controller.ts";

@Module({})
export class AppModule implements NestModule {
  static register(cfg: Config): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, ProductsController, CartsController, OrdersController, WebhooksController],
      providers: [
        { provide: CONFIG, useValue: cfg },
        { provide: APP_FILTER, useClass: DomainExceptionFilter },
        Db,
        RedisService,
        IdempotencyMiddleware,
        reserveStrategyProvider,
        OrdersService,
        CartsService,
        ExpiryWorker,
        WebhookWorker,
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(IdempotencyMiddleware).forRoutes({ path: "{*path}", method: RequestMethod.ALL });
  }
}
