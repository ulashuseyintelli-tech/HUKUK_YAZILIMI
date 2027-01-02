import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';

const FIX = 'API durdurulmalı, bu sürümün API klasöründe `prisma migrate deploy` çalıştırılmalı, ardından API yeniden başlatılmalıdır.';
const list = (names: string[]) => names.slice(0, 10).join(', ') + (names.length > 10 ? ` ve ${names.length - 10} tane daha` : '');

const { models, enums } = Prisma.dmmf.datamodel;
/** Yüklenen istemcinin var saydığı tablolar ve sütunları (`Tablo.sütun`). */
const TABLES = new Map(models.map((model) => {
  const table = model.dbName ?? model.name;
  return [table, model.fields.filter((field) => field.kind !== 'object').map((field) => `${table}.${field.dbName ?? field.name}`)] as const;
}));
/** Seçenek değerleri (`Tür=değer`). */
const OPTIONS = enums.flatMap((type) => type.values.map((value) => `${type.dbName ?? type.name}=${value.dbName ?? value.name}`));

/** Bütün sütunları eksik olan tablo tek adla yazılır. */
function missingNames(missing: Set<string>): string[] {
  const absent = [...TABLES].filter(([, columns]) => columns.every((column) => missing.has(column)));
  for (const column of absent.flatMap(([, columns]) => columns)) missing.delete(column);
  return [...absent.map(([table]) => `${table} tablosu`), ...missing];
}

/**
 * Sürüm migration'ı uygulanmamış veritabanıyla açılmaz. Yoksa API uyarmadan açılır ve eksik tabloyu kullanan mali uçlar ilk istekte 500 verir
 * (kurulum provası 27.12.2026, B8). Karşılaştırma sistem kataloğundan yapılır: kısıtlı rolün tabloda ya da `_prisma_migrations`'ta okuma hakkı
 * olmasa da çalışır. Fazladan tablo / sütun engel değildir (eski sürüme dönüşte veritabanı yeni kalır). Hiçbir şey yazmaz.
 *
 * Yalnız kural / dizin ekleyen migration bu karşılaştırmada görünmez. Rol migration geçmişini okuyabiliyorsa (tam kurulum) bekleyenler ayrıca
 * günlüğe uyarı yazılır; kısıtlı rol okuyamaz, orada bunu yalnız kurulum adımındaki ikinci `migrate deploy` gösterir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - Nest açılışı (AppModule), port dinlenmeden önce
 * </remarks>
 */
@Injectable()
export class SchemaStartupCheck implements OnModuleInit {
  private readonly logger = new Logger(SchemaStartupCheck.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    const missing = await this.prisma.$queryRaw<{ name: string }[]>`
      SELECT name FROM unnest(${[...TABLES.values()].flat().concat(OPTIONS)}::text[]) AS expected(name)
      EXCEPT SELECT c.relname || '.' || a.attname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        WHERE c.relnamespace = to_regnamespace(current_schema()) AND a.attnum > 0 AND NOT a.attisdropped
      EXCEPT SELECT t.typname || '=' || e.enumlabel FROM pg_catalog.pg_type t JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid
        WHERE t.typnamespace = to_regnamespace(current_schema())
      ORDER BY name`;
    if (missing.length) {
      throw new Error(`DB_SCHEMA_BEHIND: Uygulama açılamaz. Veritabanı bu sürümün şemasından geri; eksik: ${list(missingNames(new Set(missing.map((row) => row.name))))}. ${FIX}`);
    }
    const pending = await this.pendingMigrations();
    if (pending.length) this.logger.warn(`DB_MIGRATION_PENDING: Veritabanına uygulanmamış migration var: ${list(pending)}. ${FIX}`);
  }

  private async pendingMigrations(): Promise<string[]> {
    const [{ readable }] = await this.prisma.$queryRaw<{ readable: boolean | null }[]>`
      SELECT has_table_privilege(to_regclass(quote_ident(current_schema()) || '._prisma_migrations'), 'SELECT') AS readable`;
    if (!readable) return [];
    const applied = await this.prisma.$queryRaw<{ name: string }[]>`
      SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    const done = new Set(applied.map((row) => row.name));
    return this.shippedMigrations().filter((name) => !done.has(name));
  }

  /** API klasöründeki migration adları; dağıtımda klasör yoksa boş (yalnız uyarı üretilmez, şema denetimi yine çalışır). */
  private shippedMigrations(): string[] {
    try {
      return readdirSync(join(process.cwd(), 'prisma', 'migrations'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch {
      return [];
    }
  }
}
