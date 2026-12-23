import { Injectable, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { limited } from './f03-boundary';

const INSTALL = 'Veritabanı yöneticisi scripts/f03-guard-v1.sql dosyasını API\'nin veritabanı rolü için çalıştırmalı, ardından API yeniden başlatılmalıdır.';

/**
 * K-EK-13 — kısıtlı profilin veritabanı bağımlılığı. Müvekkilin telefon / e-posta satırlarını yalnız `f03_guard.clear_channels`
 * silebilir. İşlev migration zincirinde yoktur, elle kurulur; yokken müvekkil kartı kaydedilemez. Bu yüzden işlev yoksa ya da
 * API'nin rolü onu çalıştıramıyorsa uygulama kısıtlı profille AÇILMAZ. Profil kapalıyken hiçbir sorgu gitmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - Nest açılışı (F03ProfileModule → AppModule), port dinlenmeden önce
 * </remarks>
 */
@Injectable()
export class F03StartupCheck implements OnModuleInit {
  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    if (!limited) return;
    // Katalogdan okunur: şemayı kullanma hakkı yokken de hata yerine `false` gelir.
    const [guard] = await this.prisma.$queryRaw<{ callable: boolean }[]>`
      SELECT has_schema_privilege(n.oid, 'USAGE') AND has_function_privilege(p.oid, 'EXECUTE') AS callable
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'f03_guard' AND p.proname = 'clear_channels'
        AND pg_catalog.oidvectortypes(p.proargtypes) = 'text, text, text, integer, boolean, boolean'`;
    if (!guard) {
      throw new Error(`F03_GUARD_MISSING: Kısıtlı profil açılamaz. Veritabanında f03_guard.clear_channels işlevi kurulu değil. ${INSTALL}`);
    }
    if (!guard.callable) {
      throw new Error(`F03_GUARD_DENIED: Kısıtlı profil açılamaz. API'nin veritabanı rolü f03_guard.clear_channels işlevini çalıştıramıyor. ${INSTALL}`);
    }
  }
}
