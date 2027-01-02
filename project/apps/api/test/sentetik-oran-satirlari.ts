import { createHash, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient, RateSchedule } from '@prisma/client';
import type { VerifiedRateInput } from '../src/modules/interest-engine/rate-schedule.service';

/** Hesaba yalnız doğrulanmış, onaylı ve bitişi olan satır girer (rates/rate-selection.ts). Doğrudan satır yazan testler bunu ekler. */
export const SENTETIK_DOGRULAMA = {
  status: 'DOGRULANDI', verifiedAt: new Date('2026-01-01'), verificationMethod: 'SENTETIK_TEST', sourceUrl: 'https://example.test/sentetik-oran',
  approvedById: 'sentetik-onaylayan',
} as const;
export const SENTETIK_ORAN_SONU = new Date('2099-12-31');

type RateRow = Prisma.RateScheduleUncheckedCreateInput;
/**
 * Adaysız sentetik oran satırı. Veritabanı onaylı satırı yalnız onaylı adaydan kabul eder (S3-B, S29; kural record-integrity ve
 * rate-proposal testlerinde ölçülür); hesap testlerinin kurulumunda tetik yalnız bu yazım süresince kapatılır.
 *
 * <remarks>Çağrıldığı yerler: sentetikOranSatirlari() ve oranı kendisi kuran *.db-gated.integration.spec.ts dosyaları</remarks>
 */
export async function sentetikOranYaz(db: PrismaClient, args: { data: RateRow }): Promise<RateSchedule>;
export async function sentetikOranYaz(db: PrismaClient, args: { data: RateRow[] }): Promise<RateSchedule[]>;
export async function sentetikOranYaz(db: PrismaClient, { data }: { data: RateRow | RateRow[] }): Promise<RateSchedule | RateSchedule[]> {
  const written = await db.$transaction(async (tx) => {
    // Kapalı tetik yabancı anahtarı da denetlemez: büro burada aranır
    for (const officeId of new Set([data].flat().map((row) => row.tenantId))) await tx.office.findUniqueOrThrow({ where: { id: officeId } });
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    const rows: RateSchedule[] = [];
    for (const row of [data].flat()) rows.push(await tx.rateSchedule.create({ data: row }));
    return rows;
  });
  return Array.isArray(data) ? written : written[0];
}

/**
 * Yazma yolu testleri: oranın onaylanmış adayını ve belgesini kurar; dönen değerler oran satırına eklenir.
 *
 * <remarks>Çağrıldığı yerler: rate-schedule-write.db-gated ve rate-list.http.db-gated testleri</remarks>
 */
export async function onayliAday(db: PrismaClient, officeId: string, rate: VerifiedRateInput, approvedById: string): Promise<VerifiedRateInput> {
  const content = Buffer.from(`sentetik ${randomUUID()}`);
  const { id: sourceDocumentId } = await db.rateSourceDocument.create({
    data: { tenantId: officeId, fileName: 'sentetik.pdf', mimeType: 'application/pdf', sha256: createHash('sha256').update(content).digest('hex'), sizeBytes: content.length, content, addedBy: approvedById },
  });
  const { id: proposalId } = await db.rateProposal.create({
    data: {
      tenantId: officeId, kind: rate.interestType, validFrom: new Date(rate.validFrom), validTo: new Date(rate.validTo), annualRate: rate.annualRate, source: rate.source, sourceRef: rate.sourceRef,
      sourceUrl: rate.sourceUrl, gazetteDate: rate.gazetteDate ? new Date(rate.gazetteDate) : null, gazetteNumber: rate.gazetteNumber ?? null, verifiedAt: new Date(rate.verifiedAt),
      verificationMethod: rate.verificationMethod, calculationMethod: rate.calculationMethod, sourceDocumentId, origin: 'ELLE', preparedBy: approvedById, preparedReason: 'Sentetik',
      status: 'ONAYLANDI', decidedById: approvedById, decidedAt: new Date(), decisionReason: 'Sentetik',
    },
  });
  return { ...rate, proposalId, sourceDocumentId };
}

/**
 * DB testleri: büronun `rate_schedule` satırları (yıllık yüzde; büro yoksa kurar). Oranlar kaldırılan sabitlerle aynıdır
 * (yasal 24, ticari 40): eski tutar beklentileri değişmeden, bu kez kaynak satırdan hesaplanır.
 */
export async function sentetikOranSatirlari(
  db: PrismaClient,
  tenantId: string,
  percents: Record<string, number> = { LEGAL_3095: 24, COMMERCIAL_AVANS_3095_2_2: 40 },
): Promise<void> {
  const office = (await db.office.findUnique({ where: { tenantId } })) ?? (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } }));
  for (const [interestType, percent] of Object.entries(percents)) {
    await sentetikOranYaz(db, {
      data: {
        tenantId: office.id, interestType, annualRate: percent / 100, validFrom: new Date('2020-01-01'), validTo: SENTETIK_ORAN_SONU,
        ...SENTETIK_DOGRULAMA, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: randomUUID(),
      },
    });
  }
}

/** Oran satırı büronun silinmesini engeller: kiracıdan önce çağrılır. */
export async function sentetikOranSil(db: PrismaClient, tenantIds: string[]): Promise<void> {
  await db.rateSchedule.deleteMany({ where: { tenant: { tenantId: { in: tenantIds } } } });
}

/** Onayla yazılmış satır tetikle korunur (silinemez); yalnız tek kullanımlık test veritabanında temizlik için tetik işlem boyunca kapatılır. */
export async function onayliOranSil(db: PrismaClient, tenantIds: string[]): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    await tx.rateSchedule.deleteMany({ where: { tenant: { tenantId: { in: tenantIds } } } });
  });
}
