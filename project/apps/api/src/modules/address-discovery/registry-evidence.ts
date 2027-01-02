import { BadRequestException } from '@nestjs/common';
import { DebtorAddress, DebtorType, Prisma } from '@prisma/client';
import { foldField } from '@/common/address-hash.util';
import { toTurkeyCalendarDay, turkeyCalendarDate, turkeyToday } from '@/common/turkey-calendar';
import { recordAddressHistory } from '../debtor/address-edit';
import { typeDerivedFields } from '../debtor/address-legal-rules';
import { isInstitutionAddressSource } from '../debtor/address-verification-basis';
import { UNKNOWN_CITY } from '../debtor/institution-address';

/**
 * Nüfus adres yanıtından elverişlilik ve TK 21/2 kararı (owner kararı 27.12.2026, soru 24-B; tek tanım yeri). Kurum yanıtları
 * tablosunun yalnız iki satırı bu yola girebilir: 1 (UYAP nüfus adres sorgusu) ve 29 (nüfus müdürlüğüne adres yazısı), ikisi de yalnız
 * gerçek kişi borçluda. Satır hukukçu teyidi gelene dek kapalıdır; öteki satırlar ayarla da açılamaz.
 */
export type RegistryRow = 1 | 29;

export const uyapRegistryRow = (queryType: string, debtorType?: DebtorType): RegistryRow | undefined =>
  queryType === 'NUFUS_ADRES' && debtorType === 'INDIVIDUAL' ? 1 : undefined;

export const letterRegistryRow = (institution: string, letterType: string, debtorType?: DebtorType): RegistryRow | undefined =>
  institution === 'NUFUS' && letterType === 'ADRES_SORGU' && debtorType === 'INDIVIDUAL' ? 29 : undefined;

/** Hukukçunun teyit ettiği satırlar: "1", "29" ya da "1,29". Boş, eksik ya da başka değer kapalı demektir. */
const isConfirmed = (row: RegistryRow): boolean =>
  (process.env.ADDRESS_REGISTRY_CONFIRMED_ROWS ?? '').split(',').some((value) => value.trim() === String(row));

export interface RegistryEvidence {
  /** Yanıtta yazan kaynak sistem */
  registrySource?: string;
  /** Yanıtta yazan sorgu tarihi, YYYY-AA-GG */
  registryQueriedAt?: string;
}

export interface RegistryDecision {
  applied: boolean;
  message: string;
}

const LAWYER_DECIDES = 'Kararı görevli avukat adres kartından verebilir.';
const undecided = (reason: string): RegistryDecision => ({ applied: false, message: `Elverişlilik ve TK 21/2 kararı yazılmadı: ${reason}. ${LAWYER_DECIDES}` });
const CLOSED = 'bu yanıt türü için hukukçu teyidi henüz verilmedi';

/** Yanıt girilmeden önce ekranda görünen açıklama; bu yola girmeyen yanıtta yok. */
export const registryEvidenceNotice = (row?: RegistryRow): { open: boolean; text: string } | undefined => {
  if (!row) return undefined;
  const open = isConfirmed(row);
  return {
    open,
    text: open
      ? 'Yanıtta kaynak sistem olarak Adres Kayıt Sistemi ve sorgu tarihi yazıyorsa girin: tek adres için elverişlilik ve TK 21/2 kararı kaydedilir. Biri eksikse karar yazılmaz.'
      : `Bu yanıt elverişlilik ve TK 21/2 kararı üretmez: ${CLOSED}. Kaynak sistem ve sorgu tarihi yanıtla birlikte saklanır.`,
  };
};

const REGISTRY_NAMES = ['Adres Kayıt Sistemi', 'AKS'].map(foldField);
const TEXT_FIELDS = ['street', 'district', 'city'] as const;
const trDay = (day: string) => day.split('-').reverse().join('.');

/** Girilen kaynak ve tarih; ikisi de boşsa undefined. Tarih biçimi bozuksa yanıt hiç kaydedilmez. */
export function readRegistryEvidence(dto: RegistryEvidence): RegistryEvidence | undefined {
  const registrySource = dto.registrySource?.trim() || undefined;
  const queriedAt = dto.registryQueriedAt?.trim() || undefined;
  if (queriedAt && !(/^\d{4}-\d{2}-\d{2}$/.test(queriedAt) && toTurkeyCalendarDay(queriedAt))) throw new BadRequestException('Kaynak sistemdeki sorgu tarihi geçersiz');
  return registrySource || queriedAt ? { registrySource, registryQueriedAt: queriedAt } : undefined;
}

export const registryEvidenceText = ({ registrySource, registryQueriedAt }: RegistryEvidence): string =>
  `Kaynak sistem: ${registrySource ?? 'yazılmadı'}. Sorgu tarihi: ${registryQueriedAt ? trDay(registryQueriedAt) : 'yazılmadı'}.`;

/**
 * Kararı aynı işlemde yazar ya da neden yazmadığını döner; yanıtın kaydını etkilemez. Her kuşkuda kapalıdır: satır teyitsiz, kaynak ya da
 * tarih eksik, tarih bizim istememizden önce ya da ileride, birden çok adres, metin satırla birebir değil, avukatın kararı var ya da geri
 * alınmış, adres kurum dışı kaynaktan (sözleşme, müvekkil).
 */
export async function applyRegistryEvidence(
  tx: Prisma.TransactionClient,
  input: {
    row: RegistryRow;
    evidence?: RegistryEvidence;
    requestedAt: Date | null;
    addresses: { addressId: string; street: string; city: string; district?: string }[];
    tenantId: string;
    actorUserId?: string | null;
  },
): Promise<RegistryDecision> {
  const { row, evidence, requestedAt, addresses } = input;
  if (!isConfirmed(row)) return undecided(CLOSED);
  if (!evidence?.registrySource || !REGISTRY_NAMES.includes(foldField(evidence.registrySource))) return undecided('yanıtta kaynak sistem olarak Adres Kayıt Sistemi yazılı değil');
  const day = evidence.registryQueriedAt;
  if (!day) return undecided('yanıttaki sorgu tarihi girilmedi');
  if (day > turkeyToday()) return undecided('sorgu tarihi bugünden ileride');
  if (!requestedAt || day < turkeyCalendarDate(requestedAt)) return undecided('sorgu tarihi bizim isteğimizden önce, güncel yerleşim yeri sayılamaz');
  if (addresses.length !== 1) return undecided('yanıtta birden çok adres var, hangisinin güncel yerleşim yeri olduğu belirsiz');

  const [reported] = addresses;
  const current: DebtorAddress | null = await tx.debtorAddress.findFirst({ where: { id: reported.addressId, debtor: { tenantId: input.tenantId } } });
  const complete = TEXT_FIELDS.every((field) => foldField(reported[field])) && foldField(reported.city) !== foldField(UNKNOWN_CITY);
  if (!complete || !current?.verified || foldField(current.country) !== foldField('Türkiye') || TEXT_FIELDS.some((field) => foldField(current[field]) !== foldField(reported[field]))) {
    return undecided('kayıtlı adres bu yanıtla birebir doğrulanmadı (il ve ilçe de yazılmalıdır)');
  }
  if (current.serviceEligibility || current.tk21_2Eligibility || current.eligibilityBasis) return undecided('adreste kayıtlı bir karar var, değiştirilmedi');
  if (await tx.debtorAddressHistory.count({ where: { tenantId: input.tenantId, addressId: current.id, event: 'ELIGIBILITY_CLEARED' } })) {
    return undecided('bu adresin kararı daha önce geri alınmış');
  }
  if (current.type !== 'MERNIS' && !(current.type === 'DECLARED' && isInstitutionAddressSource(current.source))) {
    return undecided('kayıtlı adresin türü ya da kaynağı farklı, yerleşim yeri adresine çevrilmedi');
  }

  const basis =
    `Kendiliğinden, kurum yanıtları tablosunun hukukçunun teyit ettiği ${row}. satırına göre. ${registryEvidenceText(evidence)} ` +
    'Bilinen adrese önce tebligat yapılamadığını ya da o adresin elverişsiz olduğunu göstermez; TK 21/2 şerhini tebligatı çıkaran merci koyar.';
  const { count } = await tx.debtorAddress.updateMany({
    where: { id: current.id, updatedAt: current.updatedAt },
    data: {
      type: 'MERNIS',
      ...typeDerivedFields('MERNIS'),
      serviceEligibility: 'ELIGIBLE',
      tk21_2Eligibility: 'APPLICABLE',
      eligibilityBasis: basis,
      eligibilityDecidedById: null, // kararı veren kişi yok; yanıtı giren geçmişte kalır
      eligibilityDecidedAt: new Date(),
    },
  });
  if (!count) return undecided('adres bu sırada değişti');
  await recordAddressHistory(tx, input.tenantId, current, 'ELIGIBILITY_DECIDED', current.verified, input.actorUserId);
  return { applied: true, message: `Adres tebligata elverişli ve TK 21/2 uygulanabilir olarak kaydedildi. ${registryEvidenceText(evidence)} Görevli avukat adres kartından değiştirebilir.` };
}
