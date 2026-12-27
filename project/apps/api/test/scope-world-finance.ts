import type { PrismaClient } from "@prisma/client";
import { grantClientFinance } from "./finance-access";
import type { CaseKey, ScopeWorld } from "./p3-scope-world";

/**
 * Dosya görünüm kapsamını sınayan testler için mali kurulum (owner kararı 27.12.2026, soru 17-B). Kapsam dünyasının dosyalarında müvekkil
 * yoktur; müvekkili yazılı olmayan dosyanın mali bilgisi herkese kapalıdır. Her büroya TEK sentetik müvekkil açar, dosyaları ona bağlar ve
 * görme iznini yalnız `viewers` içinde adı yazılan hesaplara, yalnız kendi bürosunun müvekkili için verir.
 *
 * Kapsam ile mali izin iki ayrı kapıdır: mali izin dosya görünürlüğü vermez. İzinli kişinin aldığı 404 yalnız dosya kapsamından gelir.
 */
export async function bindScopeWorldClients(db: PrismaClient, w: ScopeWorld, viewers: readonly string[]): Promise<{ A: string; B: string }> {
  const open = async (tenantId: string, keys: CaseKey[]) => {
    const { id } = await db.client.create({ data: { tenantId, type: "COMPANY", name: `Sentetik müvekkil ${w.suffix}` } as never });
    await db.case.updateMany({ where: { tenantId, id: { in: keys.map((key) => w.c[key]) } }, data: { clientId: id } });
    return id;
  };
  const clients = { A: await open(w.tA, ["c1", "c3", "c4", "c5", "c6"]), B: await open(w.tB, ["b1"]) };
  const officeB: string[] = Object.values(w.v);
  for (const userId of viewers) {
    const inB = officeB.includes(userId);
    await grantClientFinance(db, inB ? w.tB : w.tA, userId, inB ? clients.B : clients.A);
  }
  return clients;
}
