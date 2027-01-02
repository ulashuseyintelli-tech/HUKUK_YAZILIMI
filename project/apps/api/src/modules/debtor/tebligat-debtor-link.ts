import type { Prisma } from "@prisma/client";

type Db = Pick<Prisma.TransactionClient, "caseDebtor">;

/** Muhatabı dosya borçlusu olan evrak. Satış ilanı, kıymet takdiri ve "diğer" evrakta muhatap borçlu da başkası da olabilir. */
export const TO_DEBTOR_TYPES: readonly string[] = ["ODEME_EMRI", "ICRA_EMRI", "TAHLIYE_EMRI"];
/** 89 ihbarnamesinin muhatabı dosya borçlusu değil üçüncü kişidir. */
export const THIRD_PARTY_TYPES = ["HACIZ_IHBARNAMESI_89_1", "HACIZ_IHBARNAMESI_89_2", "HACIZ_IHBARNAMESI_89_3"] as const;
export const isThirdPartyNotice = (tebligatType: string): boolean => (THIRD_PARTY_TYPES as readonly string[]).includes(tebligatType);

/** Bağı olmayan tebligatın muhatabı dosya borçlusu olmalıydı; hangisi olduğunu kullanıcı seçer. */
export const CHOOSE_DEBTOR = "Dosyada birden çok borçlu var. Tebligatın hangi borçluya çıkarılacağını seçin.";

/**
 * Tebligatın dosya borçlusu (R06b S21 K7). Bağ kayıtlıysa odur. Bağsız kayıtta yalnız evrakın muhatabı borçluysa ve dosyada, ayrılmış olanlar
 * dahil, tek borçlu varsa bellidir; ötekinde tahmin edilmez, boş döner.
 */
export async function debtorLinkOf(
  db: Db, tenantId: string, tebligat: { caseId: string; caseDebtorId?: string | null; tebligatType: string },
): Promise<{ id: string; debtorId: string } | null> {
  const select = { id: true, debtorId: true } as const;
  if (tebligat.caseDebtorId) return db.caseDebtor.findFirst({ where: { id: tebligat.caseDebtorId, case: { tenantId } }, select });
  if (!TO_DEBTOR_TYPES.includes(tebligat.tebligatType)) return null;
  const links = await db.caseDebtor.findMany({ where: { caseId: tebligat.caseId, case: { tenantId } }, select, take: 2 });
  return links.length === 1 ? links[0] : null;
}
