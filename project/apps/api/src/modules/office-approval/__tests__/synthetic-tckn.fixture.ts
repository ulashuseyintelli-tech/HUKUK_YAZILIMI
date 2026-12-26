import type { PrismaClient } from '@prisma/client';

/**
 * Denetim hanesi kuralını sağlayan ÜRETİLMİŞ kimlik numarası (gerçek kişi değildir).
 * Aynı `n` aynı kişiyi, farklı `n` farklı kişiyi temsil eder: onay testlerinde "kanıtlı kişi" (B03-b) bununla kurulur.
 */
export function syntheticTckn(n: number): string {
  const first9 = String(100000000 + n * 1111111);
  const d = first9.split('').map(Number);
  const d10 = ((((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10) + 10) % 10;
  const d11 = (d.reduce((a, b) => a + b, 0) + d10) % 10;
  return first9 + String(d10) + String(d11);
}

/**
 * Verilen hesapların HER BİRİNİ ayrı ve kanıtlı bir kişi yapar: kartı olan hesabın kartına, olmayana açılan personel
 * kartına sentetik TCKN yazar. Kişi numarası sıradan gelir; aynı büroda bir kez, bütün hesaplarla çağrılır.
 */
export async function proveTestIdentities(db: PrismaClient, tenantId: string, userIds: readonly string[]): Promise<void> {
  for (const [index, userId] of userIds.entries()) {
    const tckn = syntheticTckn(index + 1);
    const cards = [db.lawyer, db.staffMember] as unknown as Array<PrismaClient['lawyer']>;
    let linked = 0;
    for (const card of cards) linked += (await card.updateMany({ where: { userId, tenantId }, data: { tckn } })).count;
    if (linked === 0) {
      await db.staffMember.create({ data: { tenantId, userId, firstName: 'Sentetik', lastName: 'Kişi', staffType: 'SEKRETER', tckn } });
    }
  }
}

/** Birim testleri: `user.findUnique` ikamesi; her hesabı ayrı ve kanıtlı bir kişi olarak verir. */
export function syntheticPeople(tenantId: string) {
  const seen: string[] = [];
  return async ({ where }: { where: { id: string } }) => {
    if (!seen.includes(where.id)) seen.push(where.id);
    return { id: where.id, tenantId, lawyer: null, staffMember: { tenantId, tckn: syntheticTckn(seen.indexOf(where.id) + 1) } };
  };
}
