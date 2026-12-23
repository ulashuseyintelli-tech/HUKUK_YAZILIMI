import { ExecutionContext, Injectable, Logger, ServiceUnavailableException, SetMetadata } from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import { Prisma } from "@prisma/client";

const RETRY_JWT_READ = Symbol("retryJwtRead");
export const RetryJwtReadOnDisconnect = () => SetMetadata(RETRY_JWT_READ, true);

// Beş bağlantılı havuzdaki eski oturumlar peş peşe P1017 verebilir.
// Bütçe yalnız yeni doğrulama başlatmayı sınırlar, DB zaman aşımını değiştirmez.
const MAX_REVALIDATIONS = 5;
const REVALIDATION_WINDOW_MS = 1000;

@Injectable()
export class JwtAuthGuard extends AuthGuard("jwt") {
  private readonly jwtReadLogger = new Logger(JwtAuthGuard.name);

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const started = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        // Yalnız JWT doğrulaması. Kullanıcı, tenant ve tokenVersion yeniden denetlenir.
        return (await super.canActivate(context)) as boolean;
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          (error.code !== "P1017" && error.code !== "P1001") ||
          context.switchToHttp().getRequest<{ method?: string }>().method !== "GET" ||
          Reflect.getOwnMetadata(RETRY_JWT_READ, context.getHandler()) !== true
        ) {
          throw error;
        }

        this.jwtReadLogger.warn(`JWT read failed: ${error.code}, attempt=${attempt + 1}`);
        if (
          error.code === "P1001" ||
          attempt >= MAX_REVALIDATIONS ||
          performance.now() - started >= REVALIDATION_WINDOW_MS
        ) {
          throw new ServiceUnavailableException("Veritabanına geçici olarak erişilemiyor.", { cause: error });
        }
      }
    }
  }
}
