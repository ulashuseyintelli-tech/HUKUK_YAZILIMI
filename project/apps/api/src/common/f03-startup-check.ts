import { Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { financeFields, limited } from './f03-boundary';

const INSTALL = 'Veritabanı yöneticisi scripts/f03-guard-v1.sql dosyasını API\'nin veritabanı rolü için çalıştırmalı, ardından API yeniden başlatılmalıdır.';
// Kurulum dosyası var olan şemada bilerek durur ve işlev, içinde yazan rolden başkasını reddeder; bu yüzden önce rol denetlenir.
const GRANT = 'İşlev yalnız kurulumda yazılan rol içindir: önce API\'nin o rolle bağlandığını denetleyin. Rol doğruysa veritabanı yöneticisi '
  + 'ona f03_guard şemasında USAGE, işlevde EXECUTE hakkı vermeli, ardından API yeniden başlatılmalıdır.';

/**
 * Yüklenen istemcinin INSERT'e KATACAĞI mali sütunlar. İstemci bir alanı yalnız varsayılanı veritabanına bırakılmışsa
 * (`dbgenerated`) komutun dışında tutar; model ya da alan bulunamazsa da uyumsuz sayılır.
 */
function financeColumnsWrittenByClient(): string[] {
  const staff = Prisma.dmmf?.datamodel?.models.find((model) => model.name === 'StaffMember');
  return financeFields.filter((name) => {
    const value = staff?.fields.find((field) => field.name === name)?.default;
    return !(value && typeof value === 'object' && 'name' in value && value.name === 'dbgenerated');
  });
}

/**
 * K-EK-13 — kısıtlı profilin veritabanı bağımlılığı. Müvekkilin telefon / e-posta satırlarını yalnız `f03_guard.clear_channels`
 * silebilir. İşlev migration zincirinde yoktur, elle kurulur; yokken müvekkil kartı kaydedilemez. Bu yüzden işlev yoksa ya da
 * API'nin rolü onu çalıştıramıyorsa uygulama kısıtlı profille AÇILMAZ. Profil kapalıyken hiçbir sorgu gitmez.
 *
 * Y-52 — aynı rol personelin üç mali sütununa ekleme yapamaz. Eski ya da başka şemadan üretilmiş bir Prisma istemcisi bu sütunları
 * her eklemeye katar ve personel ekleme ilk istekte 42501 ile düşer. Uyumsuz istemciyle de açılmaz; başka istemciye geçilmez.
 *
 * R06b S26 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — portal bu profilde kapalıdır ve rol portal hesaplarının parola, oturum
 * ve sıfırlama sütunlarını okuyamaz. Bunlardan biri okunabiliyorsa rol belgeli sınırdan geniştir; uygulama açılmaz.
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
    const written = financeColumnsWrittenByClient();
    if (written.length) {
      throw new Error(`F03_CLIENT_MISMATCH: Kısıtlı profil açılamaz. Yüklenen Prisma istemcisi StaffMember.${written.join(', ')} varsayılanını `
        + 'veritabanına bırakmıyor. İstemci bu sürümün prisma/schema.prisma dosyasından üretilmeli (prisma generate) ya da dağıtım paketi eksiksiz '
        + 'yeniden kurulmalı, ardından API yeniden başlatılmalıdır.');
    }
    // Katalogdan okunur: şemayı kullanma hakkı yokken de hata yerine `false` gelir.
    const [guard] = await this.prisma.$queryRaw<{ callable: boolean; portalReadable: boolean }[]>`
      SELECT has_schema_privilege(n.oid, 'USAGE') AND has_function_privilege(p.oid, 'EXECUTE') AS callable,
        EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace = 'public'::regnamespace AND c.relname = 'ClientPortalUser' AND NOT a.attisdropped
            AND a.attname IN ('passwordHash', 'tokenVersion', 'resetToken', 'resetTokenExp', 'twoFactorSecret')
            AND has_column_privilege(c.oid, a.attnum, 'SELECT')) AS "portalReadable"
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'f03_guard' AND p.proname = 'clear_channels'
        AND pg_catalog.oidvectortypes(p.proargtypes) = 'text, text, text, integer, boolean, boolean'`;
    if (!guard) {
      throw new Error(`F03_GUARD_MISSING: Kısıtlı profil açılamaz. Veritabanında f03_guard.clear_channels işlevi kurulu değil. ${INSTALL}`);
    }
    if (!guard.callable) {
      throw new Error(`F03_GUARD_DENIED: Kısıtlı profil açılamaz. API'nin veritabanı rolü f03_guard.clear_channels işlevini çalıştıramıyor. ${GRANT}`);
    }
    if (guard.portalReadable) {
      throw new Error('F03_PORTAL_READABLE: Kısıtlı profil açılamaz. API\'nin veritabanı rolü müvekkil portalı hesaplarının parola ve oturum '
        + 'sütunlarını okuyabiliyor; bu profilde portal kapalıdır ve rol bu sütunları okumamalıdır. Önce API\'nin sınırlı rolle bağlandığını '
        + 'denetleyin; rol doğruysa veritabanı yöneticisi fazla okuma hakkını kaldırmalı, ardından API yeniden başlatılmalıdır.');
    }
  }
}
