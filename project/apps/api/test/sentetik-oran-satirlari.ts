import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

/** Hesaba yalnız doğrulanmış ve bitişi olan satır girer (rates/rate-selection.ts). Doğrudan satır yazan testler bunu ekler. */
export const SENTETIK_DOGRULAMA = {
  status: 'DOGRULANDI', verifiedAt: new Date('2026-01-01'), verificationMethod: 'SENTETIK_TEST', sourceUrl: 'https://example.test/sentetik-oran',
} as const;
export const SENTETIK_ORAN_SONU = new Date('2099-12-31');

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
    await db.rateSchedule.create({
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
