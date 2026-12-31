import type { PrismaClient } from '@prisma/client';

/**
 * 89/2 ve 89/3 belgesi kayıtlı üçüncü kişi ister: önceki ihbarnameler tebliğ edilmiş, süreleri dolmuş olmalıdır (İİK m. 89). Değerler
 * sentetiktir; kimlik dosya numarasından türer ki istek gövdesi kaydı önceden okumadan yazılabilsin.
 */
export const ucuncuKisiNo = (caseId: string): string => `uk-${caseId}`;

export async function tebligliUcuncuKisi(db: Pick<PrismaClient, 'thirdParty'>, tenantId: string, caseId: string, caseDebtorId: string): Promise<void> {
  const gun = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  await db.thirdParty.create({
    data: {
      id: ucuncuKisiNo(caseId), tenantId, caseDebtorId, type: 'BANKA', name: 'Sentetik Banka', address: 'Sentetik adres',
      ihbarname89_1_date: gun('2026-02-01'), ihbarname89_1_status: 'TEBLIG_EDILDI', ihbarname89_1_served_on: gun('2026-02-03'),
      ihbarname89_2_date: gun('2026-03-01'), ihbarname89_2_status: 'TEBLIG_EDILDI', ihbarname89_2_served_on: gun('2026-03-03'),
    },
  });
}
