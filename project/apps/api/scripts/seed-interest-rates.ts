/**
 * Oran tablosu denetimi ve aday hazırlama. Oran tablosuna YAZMAZ: aday, mali yetki sahibi ekranda belgesiyle onaylayınca yürürlüğe girer.
 *
 * Seçenek verilmezse HİÇBİR ŞEY YAZMAZ: her büronun kayıtlı satırlarını doğrulanmış oranlarla karşılaştırır, farkı yazar.
 *   apps/api içinde: npx ts-node@10.9.2 scripts/seed-interest-rates.ts
 * (`pnpm seed:rates` aynı betiği çağırır ama ts-node depoda bağımlılık değildir; makinede yoksa komut açılmaz.)
 *
 *   --only=LEGAL_3095[,TTK_1530,...]   yalnız verilen türler
 *   --tenant-slug=<kiracı>             yalnız o kiracının bürosu (bulunamazsa çıkış 1)
 *   --gozlem-dosyasi=<yol.json>        resmî sayfadan elle doğrulanmış yeni gözlemi ekler (biçim: rates/manual-rate-observation.ts)
 *   --gerekce="..." --yapan="..."      hazırlamanın nedeni ve hazırlayan kişi; --aday-hazirla için zorunlu, adaya yazılır
 *   --aday-hazirla                     eksik, yanlış ya da onaysız dönemler için onay bekleyen aday yazar (Ayarlar > Faiz Oranları)
 * --aday-hazirla için --tenant-slug ya da --butun-burolar açıkça verilmelidir. Etkin olmayan (askıdaki, kapanan) büroya
 * aday yazılmaz, atlandığı bildirilir. Bilinmeyen seçenek → çıkış 1, yazma yok.
 *
 * Oran değeri bu dosyada YOKTUR; tek kaynak src/modules/interest-engine/rates/verified-rate-catalog.ts.
 *
 * TCMB veri servisi veri vermediğinde (27.12.2026 ölçümü) yeni dönem şöyle girilir: TCMB "Reeskont ve Avans Faiz Oranları"
 * sayfası açılır, 31 Aralık (ya da 30 Haziran) günkü oran görülür, sayfanın SHA-256 özetiyle gözlem dosyası hazırlanır; önce
 * seçeneksiz koşuyla fark raporu okunur, sonra --aday-hazirla verilir. (Aynı iş ekrandaki elle girişle de yapılır.)
 */
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { turkeyToday } from '../src/common/turkey-calendar';
import { RateScheduleService, type VerifiedRateInput } from '../src/modules/interest-engine/rate-schedule.service';
import { InterestTypeCode } from '../src/modules/interest-engine/types/domain.types';
import { applyManualObservation } from '../src/modules/interest-engine/rates/manual-rate-observation';
import { diffRateTable, type RateTableDiff } from '../src/modules/interest-engine/rates/rate-table-diff';
import { MINIMUM_RECOVERY_KIND, PROPOSAL_ORIGIN, type OfficialValueKind } from '../src/modules/interest-engine/rates/rate-candidates';
import { RateProposalService } from '../src/modules/interest-engine/rates/rate-proposal.service';
import { RATE_ROW_SELECT, toStoredRateRow } from '../src/modules/interest-engine/rates/rate-schedule-reader';
import {
  REPOSITORY_OBSERVATIONS, trDay, verifiedRateCatalog, type RateObservations,
} from '../src/modules/interest-engine/rates/verified-rate-catalog';

const RATE_TYPES: readonly OfficialValueKind[] = [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.LEGAL_3095, InterestTypeCode.TTK_1530, MINIMUM_RECOVERY_KIND];
const ACTOR = 'seed-interest-rates';
const PROBLEM = {
  ORAN_FARKLI: 'oranı doğrulanmış orandan farklı',
  DOGRULANMAMIS: 'oranı aynı; bitiş tarihi, doğrulama bilgisi ya da onayı yok, hesaba girmez',
  KAYNAGI_YOK: 'bu dönem için doğrulanmış oran yok',
} as const;

export interface RateToolOptions {
  only: readonly OfficialValueKind[];
  tenantSlug?: string;
  allOffices: boolean;
  prepare: boolean;
  reason?: string;
  actor?: string;
  observationFile?: string;
}

export function parseArgs(argv: readonly string[]): RateToolOptions {
  const options: RateToolOptions = { only: RATE_TYPES, allOffices: false, prepare: false };
  for (const arg of argv) {
    if (arg === '--') continue; // pnpm ayırıcıyı da iletir
    const [name, ...rest] = arg.split('=');
    const value = rest.join('=').trim();
    if (arg === '--aday-hazirla') options.prepare = true;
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
  if (options.prepare && !options.tenantSlug && !options.allOffices) {
    throw new Error('Aday hazırlamak için büro açıkça seçilmelidir: --tenant-slug=<kiracı> ya da --butun-burolar');
  }
  if (options.prepare && !options.reason) throw new Error('Aday hazırlamak için --gerekce="..." gerekir');
  if (options.prepare && !options.actor) throw new Error('Aday hazırlamak için --yapan="ad soyad" gerekir');
  return options;
}

const percent = (rate: number) => `%${(rate * 100).toFixed(2).replace('.', ',')}`;
const period = (row: { validFrom: string; validTo: string | null }) => `${trDay(row.validFrom)} – ${row.validTo ? trDay(row.validTo) : 'bitiş yok'}`;

function report(diff: RateTableDiff, log: (line: string) => void): void {
  const list = (rates: readonly VerifiedRateInput[]) => rates.forEach((rate) => log(`      ${period(rate)}  ${percent(rate.annualRate)}  ${rate.sourceRef}`));
  log(`    doğru kayıtlı dönem: ${diff.matching}`);
  log(`    eksik dönem: ${diff.additions.length}`);
  list(diff.additions);
  log(`    sorunlu eski satır: ${diff.stale.length}`);
  for (const { row, problem, expected } of diff.stale) {
    log(`      ${period(row)}  ${percent(row.annualRate)}  ${PROBLEM[problem]}${problem === 'ORAN_FARKLI' ? ` (${expected.map(percent).join(', ')})` : ''}`);
  }
  log(`    eski satırla örtüşen dönem: ${diff.corrections.length}`);
  list(diff.corrections);
}

/** Denetler; yalnız açık seçenekle aday hazırlar. Dönüş: hazırlanan aday sayısı. */
export async function runRateTool(prisma: PrismaClient, options: RateToolOptions, log: (line: string) => void = console.log): Promise<{ prepared: number }> {
  const observations: RateObservations = options.observationFile
    ? applyManualObservation(REPOSITORY_OBSERVATIONS, JSON.parse(readFileSync(options.observationFile, 'utf8')), turkeyToday())
    : REPOSITORY_OBSERVATIONS;
  const offices = await prisma.office.findMany({
    where: options.tenantSlug ? { tenant: { slug: options.tenantSlug } } : undefined,
    select: { id: true, name: true, tenant: { select: { lifecycle: true } } },
    orderBy: { id: 'asc' },
  });
  if (offices.length === 0) throw new Error(options.tenantSlug ? `Kiracı bulunamadı ya da bürosu yok: ${options.tenantSlug}` : 'Büro kaydı yok');
  log(options.prepare ? 'ADAY HAZIRLAMA KİPİ: oran tablosu değişmez, adaylar onay bekler.' : 'Yalnız fark raporu; hiçbir şey yazılmaz.');
  log(`TCMB tarihçesi ${trDay(observations.history.observedThrough)} gününe kadar görülmüş; dayanak günü görülmemiş dönem listede yoktur.`);

  const service = new RateProposalService(prisma as never, new RateScheduleService(prisma as never));
  const context = { origin: PROPOSAL_ORIGIN.CATALOG, preparedBy: `${ACTOR}: ${options.actor}`, reason: options.reason ?? '' };
  const total = { prepared: 0 };
  for (const office of offices) {
    log(`\n${office.name} (${office.id})`);
    const writable = office.tenant.lifecycle === 'ACTIVE';
    if (!writable && options.prepare) log('  büro etkin değil; aday hazırlanmadı');
    for (const interestType of options.only) {
      if (options.prepare && writable) total.prepared += await service.prepareFromObservations(office.id, interestType, observations, context);
      if (interestType === MINIMUM_RECOVERY_KIND) continue; // tutar; oran tablosunda satırı yoktur
      const stored = (await prisma.rateSchedule.findMany({
        where: { tenantId: office.id, interestType }, orderBy: { validFrom: 'asc' }, select: RATE_ROW_SELECT,
      })).map(toStoredRateRow);
      const diff = diffRateTable(stored, verifiedRateCatalog(interestType, observations));
      log(`  ${interestType}`);
      report(diff, log);
    }
  }
  if (options.prepare) log(`\nHazırlanan aday: ${total.prepared}`);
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
