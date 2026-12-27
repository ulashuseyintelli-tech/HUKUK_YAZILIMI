/**
 * Oran tablosu denetimi ve elle yükleme.
 *
 * Seçenek verilmezse HİÇBİR ŞEY YAZMAZ: her büronun kayıtlı satırlarını doğrulanmış oranlarla karşılaştırır, farkı yazar.
 *   apps/api içinde: npx ts-node@10.9.2 scripts/seed-interest-rates.ts
 * (`pnpm seed:rates` aynı betiği çağırır ama ts-node depoda bağımlılık değildir; makinede yoksa komut açılmaz.)
 *
 *   --only=LEGAL_3095[,TTK_1530,...]   yalnız verilen türler
 *   --tenant-slug=<kiracı>             yalnız o kiracının bürosu (bulunamazsa çıkış 1)
 *   --gozlem-dosyasi=<yol.json>        resmî sayfadan elle doğrulanmış yeni gözlemi ekler (biçim: rates/manual-rate-observation.ts)
 *   --gerekce="..." --yapan="..."      yazmanın nedeni ve yazan kişi; --yaz ve --duzelt için zorunlu, oran geçmişine yazılır
 *   --yaz                              yalnız EKSİK dönemleri ekler; eski satırla örtüşen döneme dokunmaz, bildirir
 *   --duzelt                           yanlış / doğrulanmamış eski satırla örtüşen dönemleri YENİ satırla yazar, eski satırı
 *                                      "yerine geçildi" diye işaretler (oranı ve dönemi aynen kalır); hepsi geçmişe yazılır
 * --yaz ve --duzelt için --tenant-slug ya da --butun-burolar açıkça verilmelidir. Etkin olmayan (askıdaki, kapanan) büroya
 * yazılmaz, atlandığı bildirilir. Bilinmeyen seçenek → çıkış 1, yazma yok.
 *
 * Oran değeri bu dosyada YOKTUR; tek kaynak src/modules/interest-engine/rates/verified-rate-catalog.ts.
 *
 * TCMB veri servisi veri vermediğinde (27.12.2026 ölçümü) yeni dönem şöyle girilir: TCMB "Reeskont ve Avans Faiz Oranları"
 * sayfası açılır, 31 Aralık (ya da 30 Haziran) günkü oran görülür (yılbaşı satırı için sayfa 10 Ocak'ta ya da sonra
 * görülmelidir), sayfanın SHA-256 özetiyle gözlem dosyası hazırlanır; önce seçeneksiz koşuyla fark raporu okunur, sonra --yaz verilir.
 */
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { turkeyToday } from '../src/common/turkey-calendar';
import { RateScheduleService, type VerifiedRateInput } from '../src/modules/interest-engine/rate-schedule.service';
import { InterestTypeCode } from '../src/modules/interest-engine/types/domain.types';
import { applyManualObservation } from '../src/modules/interest-engine/rates/manual-rate-observation';
import { diffRateTable, supersededBy, type RateTableDiff } from '../src/modules/interest-engine/rates/rate-table-diff';
import { RATE_ROW_SELECT, toStoredRateRow } from '../src/modules/interest-engine/rates/rate-schedule-reader';
import {
  REPOSITORY_OBSERVATIONS, trDay, verifiedRateCatalog, type RateObservations, type VerifiedRateType,
} from '../src/modules/interest-engine/rates/verified-rate-catalog';

const RATE_TYPES: readonly VerifiedRateType[] = [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.LEGAL_3095, InterestTypeCode.TTK_1530];
const ACTOR = 'seed-interest-rates';
const PROBLEM = {
  ORAN_FARKLI: 'oranı doğrulanmış orandan farklı',
  DOGRULANMAMIS: 'oranı aynı; bitiş tarihi ya da doğrulama bilgisi yok, hesaba girmez',
  KAYNAGI_YOK: 'bu dönem için doğrulanmış oran yok',
} as const;

export interface RateToolOptions {
  only: readonly VerifiedRateType[];
  tenantSlug?: string;
  allOffices: boolean;
  write: boolean;
  correct: boolean;
  reason?: string;
  actor?: string;
  observationFile?: string;
}

export function parseArgs(argv: readonly string[]): RateToolOptions {
  const options: RateToolOptions = { only: RATE_TYPES, allOffices: false, write: false, correct: false };
  for (const arg of argv) {
    if (arg === '--') continue; // pnpm ayırıcıyı da iletir
    const [name, ...rest] = arg.split('=');
    const value = rest.join('=').trim();
    if (arg === '--yaz') options.write = true;
    else if (arg === '--duzelt') options.correct = true;
    else if (arg === '--butun-burolar') options.allOffices = true;
    else if (name === '--only') {
      const requested = value.split(',').map((type) => type.trim()).filter(Boolean);
      const unknown = requested.filter((type) => !(RATE_TYPES as readonly string[]).includes(type));
      if (requested.length === 0 || unknown.length > 0) throw new Error(`Bilinmeyen oran türü: ${unknown.join(', ') || '(boş)'}. Geçerli: ${RATE_TYPES.join(', ')}`);
      options.only = RATE_TYPES.filter((type) => requested.includes(type));
    } else if (['--tenant-slug', '--gerekce', '--yapan', '--gozlem-dosyasi'].includes(name)) {
      if (!value) throw new Error(`${name} boş olamaz`);
      if (name === '--tenant-slug') options.tenantSlug = value;
      else if (name === '--gerekce') options.reason = value;
      else if (name === '--yapan') options.actor = value;
      else options.observationFile = value;
    } else throw new Error(`Bilinmeyen seçenek: ${arg}`);
  }
  if (options.tenantSlug && options.allOffices) throw new Error('--tenant-slug ile --butun-burolar birlikte verilemez');
  if ((options.write || options.correct) && !options.tenantSlug && !options.allOffices) {
    throw new Error('Yazma için büro açıkça seçilmelidir: --tenant-slug=<kiracı> ya da --butun-burolar');
  }
  if ((options.write || options.correct) && !options.reason) throw new Error('Yazma için --gerekce="..." gerekir');
  if ((options.write || options.correct) && !options.actor) throw new Error('Yazma için --yapan="ad soyad" gerekir');
  return options;
}

const percent = (rate: number) => `%${(rate * 100).toFixed(2).replace('.', ',')}`;
const period = (row: { validFrom: string; validTo: string | null }) => `${trDay(row.validFrom)} – ${row.validTo ? trDay(row.validTo) : 'bitiş yok'}`;

function report(diff: RateTableDiff, log: (line: string) => void): void {
  const list = (rates: readonly VerifiedRateInput[]) => rates.forEach((rate) => log(`      ${period(rate)}  ${percent(rate.annualRate)}  ${rate.sourceRef}`));
  log(`    doğru kayıtlı dönem: ${diff.matching}`);
  log(`    eksik dönem (--yaz ile eklenir): ${diff.additions.length}`);
  list(diff.additions);
  log(`    sorunlu eski satır: ${diff.stale.length}`);
  for (const { row, problem, expected } of diff.stale) {
    log(`      ${period(row)}  ${percent(row.annualRate)}  ${PROBLEM[problem]}${problem === 'ORAN_FARKLI' ? ` (${expected.map(percent).join(', ')})` : ''}`);
  }
  log(`    eski satırla örtüşen dönem (yalnız --duzelt ile yazılır): ${diff.corrections.length}`);
  list(diff.corrections);
}

/** Denetler; yalnız açık seçenekle yazar. Dönüş: yazılan satır sayısı. */
export async function runRateTool(prisma: PrismaClient, options: RateToolOptions, log: (line: string) => void = console.log): Promise<{ added: number; superseded: number }> {
  const observations: RateObservations = options.observationFile
    ? applyManualObservation(REPOSITORY_OBSERVATIONS, JSON.parse(readFileSync(options.observationFile, 'utf8')), turkeyToday())
    : REPOSITORY_OBSERVATIONS;
  const offices = await prisma.office.findMany({
    where: options.tenantSlug ? { tenant: { slug: options.tenantSlug } } : undefined,
    select: { id: true, name: true, tenant: { select: { lifecycle: true } } },
    orderBy: { id: 'asc' },
  });
  if (offices.length === 0) throw new Error(options.tenantSlug ? `Kiracı bulunamadı ya da bürosu yok: ${options.tenantSlug}` : 'Büro kaydı yok');
  log(options.write || options.correct ? 'YAZMA KİPİ' : 'Yalnız fark raporu; hiçbir şey yazılmaz.');
  log(`TCMB tarihçesi ${trDay(observations.history.observedThrough)} gününe kadar görülmüş; dayanak günü görülmemiş dönem listede yoktur. Yeni yılın avans ve kanuni faiz satırı, tarihçe 10 Ocak'a kadar görülmeden listeye girmez.`);

  const service = new RateScheduleService(prisma as never);
  const actor = `${ACTOR}: ${options.actor}`;
  const total = { added: 0, superseded: 0 };
  for (const office of offices) {
    log(`\n${office.name} (${office.id})`);
    const writable = office.tenant.lifecycle === 'ACTIVE';
    if (!writable && (options.write || options.correct)) log('  büro etkin değil; yazılmadı');
    for (const interestType of options.only) {
      const stored = (await prisma.rateSchedule.findMany({
        where: { tenantId: office.id, interestType }, orderBy: { validFrom: 'asc' }, select: RATE_ROW_SELECT,
      })).map(toStoredRateRow);
      const diff = diffRateTable(stored, verifiedRateCatalog(interestType, observations));
      log(`  ${interestType}`);
      report(diff, log);
      if (options.write && writable) {
        for (const rate of diff.additions) await service.addRate(rate, office.id, { actor, reason: options.reason });
        total.added += diff.additions.length;
      }
      if (options.correct && writable && diff.corrections.length > 0) {
        const ids = supersededBy(diff);
        await service.replaceRates(diff.corrections, ids, office.id, { actor, reason: options.reason! });
        total.added += diff.corrections.length;
        total.superseded += ids.length;
      }
    }
  }
  if (options.write || options.correct) log(`\nEklenen satır: ${total.added} · yerine geçilen eski satır: ${total.superseded}`);
  return total;
}

if (require.main === module) {
  const prisma = new PrismaClient();
  Promise.resolve()
    .then(() => runRateTool(prisma, parseArgs(process.argv.slice(2))))
    .catch((error) => {
      console.error(`Hata: ${error instanceof Error ? error.message : 'bilinmeyen hata'}`);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
