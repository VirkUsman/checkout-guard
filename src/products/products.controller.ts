import { Body, Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { Db } from "../db.ts";
import { NotFoundError } from "../errors.ts";
import { asObject, int, str } from "../http/validate.ts";

interface ProductRow {
  sku: string;
  name: string;
  price_cents: number;
  on_hand: number;
  version: number;
}

function view(r: ProductRow) {
  return { sku: r.sku, name: r.name, priceCents: r.price_cents, onHand: r.on_hand, version: r.version };
}

@Controller("products")
export class ProductsController {
  private db: Db;

  constructor(@Inject(Db) db: Db) {
    this.db = db;
  }

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown) {
    const b = asObject(body);
    const row = await this.db.pool.query<ProductRow>(
      "INSERT INTO products (sku, name, price_cents, on_hand) VALUES ($1, $2, $3, $4) RETURNING *",
      [str(b, "sku", 64), str(b, "name"), int(b, "priceCents", 0), int(b, "stock", 0)],
    );
    return view(row.rows[0] as ProductRow);
  }

  @Get(":sku")
  async get(@Param("sku") sku: string) {
    const row = await this.db.pool.query<ProductRow>("SELECT * FROM products WHERE sku = $1", [sku]);
    if (!row.rows[0]) throw new NotFoundError(`product ${sku}`);
    return view(row.rows[0]);
  }
}
