import pg from "pg";

// No decorators in this file, so scripts can import it with Node's type stripping.
export function makePool(connectionString: string, max: number): pg.Pool {
  return new pg.Pool({ connectionString, max });
}

/** Run fn inside one transaction on one connection. Rolls back and rethrows on any error. */
export async function withTx<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
