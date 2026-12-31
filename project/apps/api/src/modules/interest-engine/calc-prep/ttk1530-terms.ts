/**
 * TTK m.1530 geç ödeme faizinin koşul kaydı (`ClaimItem.ttk1530Terms`). SAF; yazım denetimi ile hesap aynı kuralı kullanır.
 *
 * m.1530/2: iki ticari işletme arasında mal ya da hizmet tedariki ve alacaklının kendi borcunu yerine getirmiş olması gerekir.
 * En erken faiz günü:
 * - ODEME_SURESI: sözleşmedeki ödeme gününü izleyen gün (m.1530/3).
 * - FATURA / TESLIM / KABUL: süre yazılmamışsa ya da m.1530/5'e aykırıysa, o günü izleyen otuz günlük sürenin sonundan
 *   sonraki gün (m.1530/4 a–d).
 * Sözleşmedeki süre altmış günü aşıyorsa kayıt, istisnanın bütün koşulları beyan edilmeden alınmaz (m.1530/5).
 * Hizmet ve eser sözleşmesinde uygulanması tartışmalıdır; konu kaydedilir, uyarısı sürer.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClaimItemService.updateFromUser() → PUT /claim-items/:id (onay talebi)
 * - toClaimItemInput() → hesap motoru ve takip belgeleri
 * - checkPrincipalRecords() / CaseBalanceService.computeCaseBalance() → durma nedeni
 * </remarks>
 */
import { addDays, calculateDays } from '../segments/day-count-calculator';
import { type ClaimBucket, InterestTypeCode } from '../types/domain.types';
import { ClaimRateRecordError, day, record, reference } from './claim-rate-records';

export const TTK1530_SUBJECTS = ['MAL', 'HIZMET', 'ESER'] as const;
export const TTK1530_BASES = ['ODEME_SURESI', 'FATURA', 'TESLIM', 'KABUL'] as const;

export interface Ttk1530Terms {
  /** Alacaklı da borçlu da ticari işletme. */
  commercialEnterprises: true;
  /** Alacaklı kendi borcunu yerine getirdi. */
  creditorPerformed: true;
  subject: (typeof TTK1530_SUBJECTS)[number];
  basis: (typeof TTK1530_BASES)[number];
  /** YYYY-AA-GG: ödeme süresinin son günü ya da fatura / teslim / kabul günü. */
  basisDate: string;
  sourceReference: string;
  /** Yalnız ODEME_SURESI: sürenin sayıldığı gün (fatura, teslim ya da kabul). Eski kayıtta yoktur. */
  termCountedFrom?: string;
  /** Altmış günü aşan sürede: açık anlaşma var, ağır haksızlık yok, alacaklı KOBİ ya da üretici değil, borçlu da büyük ölçekli değil. */
  longerTermConfirmed?: true;
}

export const MAX_PAYMENT_TERM_DAYS = 60;
export const paymentTermDays = (terms: Pick<Ttk1530Terms, 'basisDate' | 'termCountedFrom'>): number | null =>
  terms.termCountedFrom ? calculateDays(terms.termCountedFrom, terms.basisDate) : null;

export type Ttk1530StopCode = 'TTK1530_TERMS_MISSING' | 'TTK1530_START_TOO_EARLY';

const BASIS_LABEL: Record<Ttk1530Terms['basis'], string> = {
  ODEME_SURESI: 'ödeme süresinin son günü', FATURA: 'faturanın alındığı gün', TESLIM: 'malın ya da hizmetin teslim günü', KABUL: 'kabul ya da gözden geçirme günü',
};

/** Boş kayıt → null; eksik ya da onaylanmamış koşul hata verir (koşul varsayılmaz). */
export function parseTtk1530Terms(value: unknown): Ttk1530Terms | null {
  if (value == null) return null;
  const raw = record(value);
  if (raw.commercialEnterprises !== true) throw new ClaimRateRecordError('TTK m.1530 yalnız iki tarafı da ticari işletme olan alacakta uygulanır; bunu onaylayın.');
  if (raw.creditorPerformed !== true) throw new ClaimRateRecordError('TTK m.1530 için alacaklının kendi borcunu yerine getirdiğini onaylayın.');
  const subject = raw.subject as Ttk1530Terms['subject'];
  if (!TTK1530_SUBJECTS.includes(subject)) throw new ClaimRateRecordError('Tedarikin konusu mal, hizmet ya da eser olmalı.');
  const basis = raw.basis as Ttk1530Terms['basis'];
  if (!TTK1530_BASES.includes(basis)) throw new ClaimRateRecordError('Faiz başlangıcının dayandığı gün seçilmeli.');
  const terms: Ttk1530Terms = { commercialEnterprises: true, creditorPerformed: true, subject, basis, basisDate: day(raw.basisDate, 'Dayanak gün'), sourceReference: reference(raw.sourceReference) };
  if (basis !== 'ODEME_SURESI' || raw.termCountedFrom == null) return terms;
  terms.termCountedFrom = day(raw.termCountedFrom, 'Sürenin sayıldığı gün');
  const days = paymentTermDays(terms)!;
  if (days < 0) throw new ClaimRateRecordError('Sürenin sayıldığı gün, ödeme süresinin son gününden sonra olamaz.');
  if (days <= MAX_PAYMENT_TERM_DAYS) return terms;
  if (raw.longerTermConfirmed !== true) {
    throw new ClaimRateRecordError(
      `Ödeme süresi ${days} gün; TTK m.1530/5 altmış günü aşan süreyi yalnız açık anlaşma varsa, alacaklı aleyhine ağır haksızlık yoksa kabul eder; alacaklı KOBİ ya da tarım / hayvan üreticisiyse veya borçlu büyük ölçekli işletmeyse hiç kabul etmez. ` +
        'Bu koşulların sağlandığını onaylayın ya da dayanak olarak fatura, teslim veya kabul gününü seçin.',
    );
  }
  return { ...terms, longerTermConfirmed: true };
}

/** Kanunun faizi başlattığı ilk gün. */
export const earliestTtk1530Start = (terms: Ttk1530Terms): string => addDays(terms.basisDate, terms.basis === 'ODEME_SURESI' ? 1 : 31);

const trDate = (iso: string): string => iso.split('-').reverse().join('.');

export function ttk1530Stop(bucket: Pick<ClaimBucket, 'interestType' | 'startDate' | 'ttk1530' | 'nonAccruing'>): { code: Ttk1530StopCode; message: string } | null {
  if (bucket.interestType !== InterestTypeCode.TTK_1530 || bucket.nonAccruing) return null;
  const terms = bucket.ttk1530;
  if (!terms) {
    return {
      code: 'TTK1530_TERMS_MISSING',
      message: 'TTK m.1530 faizi seçildi ama koşulları kayıtlı değil: iki ticari işletme, mal ya da hizmet tedariki, alacaklının ifası ve ödeme günü. Koşulları yazın ya da başka bir faiz türü seçin.',
    };
  }
  const earliest = earliestTtk1530Start(terms);
  if (bucket.startDate >= earliest) return null;
  return {
    code: 'TTK1530_START_TOO_EARLY',
    message: `Faiz ${trDate(bucket.startDate)} gününden başlatılmış; TTK m.1530'a göre en erken ${trDate(earliest)} gününden işler (${BASIS_LABEL[terms.basis]}: ${trDate(terms.basisDate)}). Faiz başlangıcını düzeltin.`,
  };
}
