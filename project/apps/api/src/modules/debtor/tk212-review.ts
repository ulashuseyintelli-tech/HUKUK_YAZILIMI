import { Prisma, type DebtorType, type Tebligat } from "@prisma/client";
import { limited } from "@/common/f03-boundary";
import { foldField } from "@/common/address-hash.util";
import { COMPANY_TK21_2_CLOSED, tk212Open } from "./address-legal-rules";
import { addressFullText } from "./address-edit";
import { NOT_CALCULATED, NOT_STOPPED } from "./service-term";
import { debtorLinkOf, isThirdPartyNotice } from "./tebligat-debtor-link";

/**
 * Muhtara bırakıldı, ancak tebliğ rejimi ve tarihi yazılmadı: insan incelemesi bekler (TebligatService.recordPttResult). Tereke / kamu
 * kurumu borçlusunda avukat muhatabı ve gerekçesini yazıp incelemeyi kapattıysa beklemez (soru 26/A, tebligat/recipient-decision.ts).
 */
export const AWAITING_TK21_2_REVIEW = {
  status: "MUHTARLIGA_BIRAKILDI",
  pttResult: { not: null },
  tk21Type: null,
  nextAction: null,
  metadata: { path: ["recipientReview"], equals: Prisma.DbNull },
} satisfies Prisma.TebligatWhereInput;

/** AWAITING_TK21_2_REVIEW koşulunun okunmuş satırdaki karşılığı. */
export const awaitsTk212Review = (row: Partial<Pick<Tebligat, "status" | "pttResult" | "tk21Type" | "nextAction" | "metadata">>): boolean =>
  row.status === "MUHTARLIGA_BIRAKILDI" && !!row.pttResult && !row.tk21Type && !row.nextAction && !(row.metadata as { recipientReview?: unknown } | null | undefined)?.recipientReview;

type Db = Pick<Prisma.TransactionClient, "debtorAddress" | "debtorAddressHistory" | "caseDebtor" | "debtor">;
type AddressText = { street: string; district: string | null; city: string };

/** `id` büro süzgecinden geçmiş dosya borçlusundan ya da adresten gelir. */
const debtorTypeOf = async (db: Pick<Db, "debtor">, id?: string): Promise<DebtorType | undefined> =>
  id ? (await db.debtor.findUnique({ where: { id }, select: { type: true } }))?.type : undefined;

/** Tebligatın borçlusu özel hukuk tüzel kişisi mi; borçlu bağı yoksa kendiliğinden belli olan borçluya bakılır. */
export async function isCompanyTebligat(db: Db, tenantId: string, tebligat: Parameters<typeof debtorLinkOf>[2]): Promise<boolean> {
  return (await debtorTypeOf(db, (await debtorLinkOf(db, tenantId, tebligat))?.debtorId)) === "COMPANY";
}

/** OTHER_TEXT: "uygulanabilir" kararı var ama evrakın gittiği metin için değil. */
export type Tk212Decision = "APPLICABLE" | "NOT_APPLICABLE" | "OTHER_TEXT" | null;

/**
 * Tebligatın çıkarıldığı adres için kayıtlı TK 21/2 kararı. Tebligat adres satırına bağlıysa yalnız o satıra; bağlı değilse, satır silinmişse
 * ya da metni sonradan değişmişse borçlunun metni aynı olan adresine bakılır. Böyle bir adres varsa kararsız olsa da geçmişe dönülmez
 * (R06b S22): eski satırın kararı yeni eklenen adrese geçmez. O da yoksa metnin geçmişteki son hâline
 * bakılır: metin düzenlenince karar satırdan düşer, evrak eski metne gitmiştir. Hiçbiri yoksa eldeki satırın kararı okunur; metni
 * tebligattakinden başka olan adresin, tebligat ona bağlı olsa da "uygulanabilir" kararı yetmez. Aday olmayan türdeki ya da özel hukuk tüzel kişisindeki eski "uygulanabilir"
 * kararı yok sayılır (soru 25/B). ELIGIBILITY_CLEARED aranmaz; kullanıcının kaldırdığı karar yeniden canlanmaz.
 */
export async function tk212DecisionOf(
  db: Db, tenantId: string, tebligat: { caseId: string; tebligatType: string; addressId?: string | null; caseDebtorId?: string | null; addressText: string },
): Promise<Tk212Decision> {
  type Row = { tk21_2Eligibility: string | null; type: string };
  const link = await debtorLinkOf(db, tenantId, tebligat);
  const linked = tebligat.addressId ? await db.debtorAddress.findFirst({ where: { id: tebligat.addressId, debtor: { tenantId } } }) : null;
  const debtorType = await debtorTypeOf(db, link?.debtorId ?? linked?.debtorId);
  /** Çelişen iki karardan "uygulanamaz" geçerlidir. */
  const either = (rows: Row[]) => (["NOT_APPLICABLE", "APPLICABLE"] as const).find((decision) => rows.some((row) => row.tk21_2Eligibility === decision && (decision !== "APPLICABLE" || tk212Open(row.type, debtorType)))) ?? null;
  const elsewhere = (rows: Row[]): Tk212Decision => (either(rows) === "APPLICABLE" ? "OTHER_TEXT" : either(rows));
  const sameText = (row: AddressText) => foldField(addressFullText(row)) === foldField(tebligat.addressText);
  const history = (where: Prisma.DebtorAddressHistoryWhereInput) =>
    db.debtorAddressHistory.findMany({
      where: { ...where, tenantId, event: { in: ["DELETED", "TEXT_CHANGED"] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
  const addresses = link ? await db.debtorAddress.findMany({ where: { debtorId: link.debtorId } }) : [];
  const matching = addresses.filter(sameText);
  if (tebligat.addressId) {
    const address = linked;
    if (address && sameText(address)) return either([address]);
    const past = await history({ addressId: tebligat.addressId });
    if (matching.length && (!address || past.some(sameText))) return either(matching);
    const sent = either(past.filter(sameText).slice(0, 1));
    if (sent) return sent;
    return elsewhere(address ? [address] : past.filter((row) => row.event === "DELETED"));
  }
  if (!link) return null;
  if (matching.length) return either(matching);
  return either((await history({ debtorId: link.debtorId })).filter(sameText).slice(0, 1)) ?? elsewhere(addresses.filter((row) => row.type === "MERNIS"));
}

/** Yazılmış TK 21/2 sonucuna dayanılamamasının nedeni; yoksa null: adres için "uygulanamaz" kararı var ya da borçlu özel hukuk tüzel kişisi (soru 25/B). */
export const tk212Closed = async (db: Db, tenantId: string, tebligat: Parameters<typeof tk212DecisionOf>[2]): Promise<"COMPANY" | "NOT_APPLICABLE" | null> => {
  if (await isCompanyTebligat(db, tenantId, tebligat)) return "COMPANY";
  return (await tk212DecisionOf(db, tenantId, tebligat)) === "NOT_APPLICABLE" ? "NOT_APPLICABLE" : null;
};

/** Bu metin için verilmiş, bugün geçerli olmayan son karar; yalnız gösterilir, hiçbir hesaba girmez (R06b S22). */
export interface PreviousDecision {
  serviceEligibility: string | null;
  tk21_2Eligibility: string | null;
  basis: string | null;
  decidedAt: Date | null;
}

/** Borçlunun aynı metinli adresinin geçmişteki son kararı (metin değişmiş, adres silinmiş ya da karar kalkmış olabilir). */
export async function previousDecisionOf(db: Pick<Db, "debtorAddressHistory">, tenantId: string, debtorId: string, fullText: string): Promise<PreviousDecision | undefined> {
  const rows = await db.debtorAddressHistory.findMany({
    where: { tenantId, debtorId, OR: [{ serviceEligibility: { not: null } }, { tk21_2Eligibility: { not: null } }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const last = rows.find((row) => foldField(addressFullText(row)) === foldField(fullText));
  return last && { serviceEligibility: last.serviceEligibility, tk21_2Eligibility: last.tk21_2Eligibility, basis: last.eligibilityBasis, decidedAt: last.eligibilityDecidedAt };
}

/** Tebligatı ayrı incelemeyle yürütülen borçlu türleri (R06b S21 K8): muhatap ve yol buradan belirlenmez, avukat belirler. */
const SEPARATE_REVIEW: Partial<Record<DebtorType, { to: string; of: string }>> = {
  ESTATE: { to: "Tereke borçlusuna", of: "tereke borçlusunun" },
  PUBLIC_INSTITUTION: { to: "Kamu kurumu borçluya", of: "kamu kurumu borçlunun" },
};

/** Tebligatın borçlusu ayrı inceleme isteyen türdeyse o tür. Borçlu bağı yoksa dosyanın etkin borçlularına bakılır; `mixed`: başka tür de var. */
export async function separateReviewOf(
  db: Db, tenantId: string, { caseId, caseDebtorId, tebligatType }: { caseId: string; caseDebtorId?: string | null; tebligatType: string },
) {
  let types: DebtorType[];
  if (!caseDebtorId && isThirdPartyNotice(tebligatType)) return null; // muhatap dosya borçlusu değil
  if (caseDebtorId) {
    const link = await db.caseDebtor.findFirst({ where: { id: caseDebtorId, case: { tenantId } }, select: { debtorId: true } });
    const debtor = link && (await db.debtor.findUnique({ where: { id: link.debtorId }, select: { type: true } }));
    types = debtor ? [debtor.type] : [];
  } else {
    const links = await db.caseDebtor.findMany({
      where: { caseId, case: { tenantId }, lifecycleStatus: "ACTIVE" },
      select: { debtor: { select: { type: true } } },
    });
    types = links.map((link) => link.debtor.type);
  }
  const found = types.find((type) => SEPARATE_REVIEW[type]);
  return found ? { type: found as "ESTATE" | "PUBLIC_INSTITUTION", ...SEPARATE_REVIEW[found]!, mixed: types.some((type) => type !== found) } : null;
}

export interface Tk212Review {
  text: string;
}

type ReviewedTebligat = Pick<Tebligat, "caseId" | "tebligatType" | "addressText"> &
  Partial<Pick<Tebligat, "caseDebtorId" | "addressId" | "addressType" | "ilanDate" | "pttResult">>;

/**
 * İnceleme bekleyen muhtar sonucunun açıklaması (R06b S21 K7). Süresi bilinmediği için olası bir son gün de verilmez (owner kararı
 * 27.12.2026, soru 27): "hesaplanamadı", nedeni ve ne yapılacağı söylenir.
 */
export async function describeTk212Review(db: Db, tenantId: string, tebligat: ReviewedTebligat): Promise<Tk212Review> {
  const [reason, next] = await reviewReason(db, tenantId, tebligat);
  return { text: `${NOT_CALCULATED} ${reason} ${NOT_STOPPED}${next && ` ${next}`}` };
}

async function reviewReason(db: Db, tenantId: string, tebligat: ReviewedTebligat): Promise<[string, string]> {
  if (limited) return ["TK 21/2 incelemesi bekliyor.", ""]; // kısıtlı profil adres kararını okuyamaz
  const separate = await separateReviewOf(db, tenantId, tebligat);
  if (separate && !separate.mixed) return [`${separate.of[0].toLocaleUpperCase("tr")}${separate.of.slice(1)} tebligatı ayrı inceleme gerektirir.`, "Sonucu görevli avukat incelesin."];
  if ((tebligat.addressType === "BILINEN" || tebligat.pttResult === "IMTINA") && !tebligat.ilanDate) {
    return ["İhbarnamenin kapıya yapıştırıldığı gün girilmemiş.", "Mazbatadaki yapıştırma gününü yazıp posta sonucunu yeniden girin."]; // TK 21/1 (soru 57)
  }
  if (!tebligat.caseDebtorId && isThirdPartyNotice(tebligat.tebligatType)) {
    return ["Evrakın muhatabı dosya borçlusu değil; adresi için TK 21/2 kararı kayıtlı değildir.", "Sonucu görevli avukat incelesin."];
  }
  const link = await debtorLinkOf(db, tenantId, tebligat);
  if (!link) return ["Tebligatın hangi borçluya çıkarıldığı kayıtlı değil.", "Posta sonucunu borçlusunu seçerek yeniden girin."];
  if ((await debtorTypeOf(db, link.debtorId)) === "COMPANY") return [COMPANY_TK21_2_CLOSED, "Sonucu görevli avukat incelesin."];
  switch (await tk212DecisionOf(db, tenantId, tebligat)) {
    case "NOT_APPLICABLE":
      return ["Bu adres için TK 21/2 uygulanamaz kararı kayıtlı.", "Sonucu inceleyin; karar değişecekse adres kartında değiştirip sonucu yeniden girin."];
    case "OTHER_TEXT":
      return ["TK 21/2 uygulanabilir kararı tebligattaki adres metni için verilmemiş.", "Adres kartındaki metin tebligattakiyle aynıyken karar girilsin, sonra sonuç yeniden girilsin."];
    case "APPLICABLE":
      return tebligat.ilanDate
        ? ["TK 21/2 uygulanabilir kararı kayıtlı.", "Posta sonucunu yeniden girin."]
        : ["TK 21/2 uygulanabilir kararı kayıtlı, ancak ihbarnamenin kapıya yapıştırıldığı gün girilmemiş.", "Mazbatadaki yapıştırma gününü yazıp posta sonucunu yeniden girin."];
  }
  const previous = await previousDecisionOf(db, tenantId, link.debtorId, tebligat.addressText);
  return [
    `TK 21/2 kararı yok.${previous?.tk21_2Eligibility ? " Bu adres metninin önceki kararı kendiliğinden geçerli olmaz; gerekçesi adres kartındadır." : ""}`,
    "Kararı görevli avukat adres kartında kaydetsin, sonra sonuç yeniden girilsin.",
  ];
}
