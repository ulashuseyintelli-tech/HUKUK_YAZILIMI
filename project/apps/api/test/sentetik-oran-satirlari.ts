import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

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
        tenantId: office.id, interestType, annualRate: percent / 100, validFrom: new Date('2020-01-01'), validTo: null,
        source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: randomUUID(),
      },
    });
  }
}

/** Oran satırı büronun silinmesini engeller: kiracıdan önce çağrılır. */
export async function sentetikOranSil(db: PrismaClient, tenantIds: string[]): Promise<void> {
  await db.rateSchedule.deleteMany({ where: { tenant: { tenantId: { in: tenantIds } } } });
}
