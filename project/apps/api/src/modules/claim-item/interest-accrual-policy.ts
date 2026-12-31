/**
 * TBK100 Interest Accrual Contract v1 (owner-locked, 2026-07-03).
 *
 * İlke: interestStartDate sessizce dueDate/issueDate'ten türetilmez. "Faiz bilgisi eksik" (UNKNOWN)
 * ile "bilinçli faizsiz" (NO_INTEREST) hukuken aynı şey değildir — sessizce karıştırılmaz.
 *
 * Varsayım matrisi (yalnız değer DTO'da hiç sağlanmamışsa uygulanır — mekanik itemType sınıflaması,
 * hukuki tahmin DEĞİL): PRINCIPAL → UNKNOWN (DB default zaten bu). COST/ANCILLARY/TAX/ATTORNEY_FEE →
 * NO_INTEREST (mevcut "sabit tutar" davranışının açık hale getirilmesi, yeni bir karar değil).
 *
 * SAF FONKSİYON: DB/prisma yok. İzole test edilebilir.
 */

import { BadRequestException } from '@nestjs/common';

// ClaimItemType gerçek enum üyeleri (schema.prisma:5026-5041). Bu liste yalnız GERÇEK enum
// üyelerini içerir — 'COMMISSION' burada YOK: kural motorunun (claim-engine-rules.yaml) iç
// etiketi, ClaimItemService.mapItemType() tarafından yaratma ÖNCESİ 'EXPENSE'e çevrilir
// (claim-item.service.ts:732-744); ClaimItem hiçbir zaman itemType='COMMISSION' ile saklanmaz.
// YARGILAMA_GIDERI bilinçli olarak bu listede YOK: tür eklenmesi faiz işletme kararı değildir; açık değer
// verilmezse durum UNKNOWN kalır (owner 12.11.2026, P02).
const NO_INTEREST_DEFAULT_ITEM_TYPES: ReadonlySet<string> = new Set([
  'EXPENSE',
  'FEE',
  'ATTORNEY_FEE',
  'CHECK_PENALTY',
  'PENALTY',
  'CONTRACTUAL_PENALTY',
  'OTHER',
  'TAX_KDV',
  'TAX_BSMV',
  'TAX_KKDF',
]);

/**
 * itemType'a göre mekanik varsayım (yalnız `provided` undefined ise çağrılır — açık değeri ASLA ezmez).
 */
export function defaultInterestAccrualStatusForItemType(itemType: string, attorneyFeeBasis?: string | null): 'UNKNOWN' | 'NO_INTEREST' {
  // İlamda hükmedilen vekâlet ücretine faiz istenebilir: yargılama gideri gibi seçilmeden faizsiz sayılmaz
  if (itemType === 'ATTORNEY_FEE' && attorneyFeeBasis === 'JUDGMENT_AWARDED') return 'UNKNOWN';
  return NO_INTEREST_DEFAULT_ITEM_TYPES.has(itemType) ? 'NO_INTEREST' : 'UNKNOWN';
}

/** Kayıtta ve ekranda görünen gerekçe. Kanun hükmü değildir; bu üç kalemde faize dair açık kural bulunamadı. */
export const OFFICE_NO_INTEREST_REASON = 'Büro tercihi: takip masrafı, icra vekâlet ücreti ve tahsil harcı varsayılan olarak faizsiz gelir.';

const OFFICE_NO_INTEREST_DUE_TYPES: ReadonlySet<string> = new Set(['EXPENSE', 'HARC', 'VEKALET_UCRETI']);
const INTEREST_CHOICE_FIELDS = ['interestAccrualStatus', 'noInterestReason', 'interestTypeCode', 'interestType', 'interestRate', 'interestStartDate'] as const;

/**
 * Faiz için hiçbir şey seçilmeden eklenen masraf, harç ve icra vekâlet ücretini büro tercihiyle faizsiz yapar (S24-A).
 * İlamda hükmedilen vekâlet ücreti ayrı değerlendirilir: kaynağı ilamsa ya da ilam ihtimali varken seçilmemişse dokunulmaz.
 *
 * <remarks>Çağrıldığı yerler: CaseService.create() (dues), CaseService.createDue()</remarks>
 */
export function withOfficeNoInterestDefault<T extends object>(due: T, judgmentCase = false): T {
  const input = due as Record<string, unknown>;
  if (!OFFICE_NO_INTEREST_DUE_TYPES.has(String(input.type)) || INTEREST_CHOICE_FIELDS.some((field) => input[field] != null)) return due;
  const mayBeJudgment = judgmentCase || input.sourceDocumentType === 'ILAM' || input.sourceDocumentType === 'KARAR';
  if (input.type === 'VEKALET_UCRETI' && input.attorneyFeeBasis !== 'ENFORCEMENT_TARIFF' && (input.attorneyFeeBasis || mayBeJudgment)) return due;
  return { ...due, interestAccrualStatus: 'NO_INTEREST', noInterestReason: OFFICE_NO_INTEREST_REASON };
}

export interface InterestAccrualEffectiveState {
  interestAccrualStatus: string;
  interestType?: string | null;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestStartDate?: string | Date | null;
  interestStartDateProvenance?: string | null;
  noInterestReason?: string | null;
  noInterestConfirmedById?: string | null;
}

/**
 * Yaratma/güncelleme SONRASI etkin durumu (mevcut kayıt + dto override'ları) doğrular.
 * İhlalde BadRequestException fırlatır — sessiz kabul YOK.
 *
 * `noInterestExplicitlyRequested`: true ise (caller dto'da interestAccrualStatus=NO_INTEREST'i AÇIKÇA
 * yazdıysa) audit alanları zorunlu. Mekanik itemType-varsayımı (caller hiç değer göndermediyse) audit
 * İSTEMEZ — bu yeni bir karar değil, mevcut davranışın yazıya dökülmesidir.
 */
export function validateInterestAccrualState(
  state: InterestAccrualEffectiveState,
  noInterestExplicitlyRequested: boolean,
): void {
  const { interestAccrualStatus, interestType, interestStartDate, interestStartDateProvenance } = state;

  if (interestAccrualStatus === 'ACCRUES') {
    // Akdi, TTK 1530 ve mevduat türlerinin eski (üç değerli) karşılığı yoktur; tür kodu yeterlidir.
    if (!interestType && !state.interestTypeCode) {
      throw new BadRequestException('interestAccrualStatus=ACCRUES için faiz türü zorunludur.');
    }
    if (!interestStartDateProvenance) {
      throw new BadRequestException('interestAccrualStatus=ACCRUES için interestStartDateProvenance zorunludur.');
    }
    // ENFORCEMENT_PROCEEDING_DATE istisnası: motor Case.caseDate'ten mekanik çözer (assembler'da),
    // DTO seviyesinde interestStartDate zorunlu tutulmaz.
    if (!interestStartDate && interestStartDateProvenance !== 'ENFORCEMENT_PROCEEDING_DATE') {
      throw new BadRequestException(
        'interestAccrualStatus=ACCRUES için interestStartDate zorunludur (yalnız ENFORCEMENT_PROCEEDING_DATE provenance\'ı hariç).',
      );
    }
    return;
  }

  if (interestAccrualStatus === 'NO_INTEREST') {
    if (interestType || state.interestTypeCode || state.interestRate != null || interestStartDate || interestStartDateProvenance) {
      throw new BadRequestException(
        'interestAccrualStatus=NO_INTEREST iken faiz türü/oranı/başlangıç alanları boş olmalıdır.',
      );
    }
    if (noInterestExplicitlyRequested) {
      if (!state.noInterestReason || !state.noInterestConfirmedById) {
        throw new BadRequestException(
          'interestAccrualStatus açıkça NO_INTEREST yapılırken noInterestReason ve noInterestConfirmedById zorunludur.',
        );
      }
    }
    return;
  }

  // UNKNOWN: kısıt yok — "henüz bilinmiyor" durumu serbesttir.
}
