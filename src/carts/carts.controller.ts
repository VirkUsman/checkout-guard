import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { asObject, int, str, uuid } from "../http/validate.ts";
import { CartsService } from "./carts.service.ts";

@Controller("carts")
export class CartsController {
  private carts: CartsService;

  constructor(@Inject(CartsService) carts: CartsService) {
    this.carts = carts;
  }

  @Post()
  @HttpCode(201)
  create() {
    return this.carts.create();
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.carts.view(uuid(id, "cart id"));
  }

  @Post(":id/items")
  @HttpCode(201)
  add(@Param("id") id: string, @Body() body: unknown) {
    const b = asObject(body);
    return this.carts.addItem(uuid(id, "cart id"), str(b, "sku", 64), int(b, "qty", 1, 1000));
  }

  @Delete(":id/items/:sku")
  remove(@Param("id") id: string, @Param("sku") sku: string) {
    return this.carts.removeItem(uuid(id, "cart id"), sku);
  }

  @Post(":id/checkout")
  @HttpCode(201)
  checkout(@Param("id") id: string) {
    return this.carts.checkout(uuid(id, "cart id"));
  }
}
