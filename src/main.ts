import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.ts";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const app = await NestFactory.create(AppModule.register(cfg), { logger: ["error", "warn", "log"] });
  app.enableShutdownHooks();
  await app.get(Db).migrate();
  await app.listen(cfg.port);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
