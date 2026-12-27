import { NestFactory } from "@nestjs/core";
import { ValidationPipe } from "@nestjs/common";
import { AppModule } from "./app.module";
import { applyTrustProxy } from "./common/trust-proxy.config";
import { listenAlsoOn, resolveListenHosts } from "./listen-address";
import { ADDRESS_WARNING_HEADER } from "./modules/debtor/address-warning.interceptor";
import { PATH_WARNING_HEADER } from "./modules/template-engine/path-warning.interceptor";
import { INTEREST_WARNING_HEADER } from "./modules/template-engine/verified-interest-rate";
import { PublicIntakeRateLimitStore } from "./modules/client-intake-public/public-intake-rate-limit.store";

async function bootstrap() {
  // K-EK-23: ayar yokken yalnız bu bilgisayar. Geçersiz ayarda uygulama kurulmadan durur.
  const [listenHost, ...otherHosts] = resolveListenHosts();

  // BOOT SAFLIĞI: API boot'u DB'ye YAZMAZ (seed/db push yok). Veri kurulumu artık
  // explicit komutla: `pnpm db:seed` (prisma/seed.ts) veya `pnpm db:bootstrap` (migrate deploy+seed).
  const app = await NestFactory.create(AppModule);

  // PF-005: Reverse proxy arkasında gerçek client IP'si için (tek hop; ayrıntı trust-proxy.config.ts)
  applyTrustProxy(app);

  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(",") || ["http://localhost:3000"],
    credentials: true,
    exposedHeaders: [ADDRESS_WARNING_HEADER, PATH_WARNING_HEADER, INTEREST_WARNING_HEADER], // tarayıcı indirilen belgenin uyarılarını okuyabilsin
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    })
  );

  app.setGlobalPrefix("api");

  const port = process.env.PORT || 8080;
  await app.listen(port, listenHost);
  await listenAlsoOn(app, otherHosts);
  void app.get(PublicIntakeRateLimitStore).watch(); // K-EK-15: Redis yayın ön koşuludur; durunca uyarı üretilir.
  console.log(`🚀 API running on http://localhost:${port} (dinleme adresi: ${[listenHost, ...otherHosts].join(", ")})`);
}

bootstrap();
