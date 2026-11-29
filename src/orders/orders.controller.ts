import { Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { uuid } from "../http/validate.ts";
import { OrdersService } from "./orders.service.ts";

@Controller("orders")
export class OrdersController {
  private orders: OrdersService;

  constructor(@Inject(OrdersService) orders: OrdersService) {
    this.orders = orders;
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.orders.view(uuid(id, "order id"));
  }

  @Get(":id/events")
  history(@Param("id") id: string) {
    return this.orders.history(uuid(id, "order id"));
  }

  @Post(":id/pay")
  @HttpCode(200)
  pay(@Param("id") id: string) {
    return this.orders.fire(uuid(id, "order id"), "pay");
  }

  @Post(":id/fulfil")
  @HttpCode(200)
  fulfil(@Param("id") id: string) {
    return this.orders.fire(uuid(id, "order id"), "fulfil");
  }

  @Post(":id/cancel")
  @HttpCode(200)
  cancel(@Param("id") id: string) {
    return this.orders.fire(uuid(id, "order id"), "cancel");
  }

  @Post(":id/refund")
  @HttpCode(200)
  refund(@Param("id") id: string) {
    return this.orders.fire(uuid(id, "order id"), "refund");
  }
}
