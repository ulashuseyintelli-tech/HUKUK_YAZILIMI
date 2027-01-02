import type { PrismaClient } from "@prisma/client";

/**
 * Owner kararı 27.12.2026, soru 5: dosyaya bağlı görevi yalnız ayrı izni olan kişi açar. Test dünyaları kimseye varsayılan izin
 * VERMEZ; başka bir kuralı sınarken dosyaya görev açan testler izni burada, kişi adıyla verir. Ürün modülü içe aktarmaz: kısıtlı
 * profil ortamını uygulamadan önce kuran testler de kullanır.
 */
export async function allowCaseTaskCreate(db: PrismaClient, tenantId: string, ...userIds: string[]): Promise<void> {
  await db.permissionGrant.createMany({
    data: userIds.map((subjectUserId) => ({ tenantId, subjectUserId, permissionKey: "office.case_tasks.create", effect: "ALLOW" as const, scope: "GLOBAL" as const })),
  });
}
