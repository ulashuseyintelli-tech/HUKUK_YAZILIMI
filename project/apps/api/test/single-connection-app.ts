import { INestApplication } from "@nestjs/common";
import { resolveTestDatabaseUrl } from "./test-db-env";

/**
 * Uygulamayı TEK veritabanı bağlantısıyla açıp verilen işi yaptırır. Bir işlem (transaction) içinde ikinci bağlantı isteyen kod burada zaman
 * aşımına uğrar; geniş havuzda aynı kusur yalnız eşzamanlı isteklerde görünür (D05-Y2).
 */
export async function withSingleConnectionApp(open: () => Promise<INestApplication>, work: (app: INestApplication) => Promise<void>): Promise<void> {
  const url = new URL(resolveTestDatabaseUrl(process.env)!);
  url.searchParams.set("connection_limit", "1");
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.toString();
  let app: INestApplication | undefined;
  try {
    app = await open();
    await work(app);
  } finally {
    await app?.close();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}
