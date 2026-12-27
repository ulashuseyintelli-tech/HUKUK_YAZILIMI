/**
 * K3-L KP-2 (owner kararı 2026-10-01) — dosya faiz türünün kaynağı:
 *  - Yeni dosyada tür istekte açıkça gelmediyse şema varsayılanı (YASAL) KESİN tercih sayılmaz: kaynak SYSTEM_DEFAULT yazılır.
 *  - Mevcut dosyaların faiz türü DEĞİŞTİRİLMEZ; kaynağı doğrulanamayan eski YASAL uyarıyla gösterilir, geçersiz sayılmaz.
 *  - TK-13 (yeni dosya kısmı): açıkça seçilmiş YASAL belge şablonunda "belirtilmemiş" sayılıp TİCARİ ile ezilmez; kaynağı
 *    bilinmeyen eski YASAL'da tür tahmin edilmez: kambiyo dosyasında belge durur, seçim istenir (K-09).
 */
import { CaseService } from '../case.service';
import { filingInterestOf } from '../../template-engine/filing-claims';
import {
  caseInterestTypeSourceForCreate,
  isExplicitCaseInterestType,
  isUnconfirmedDefaultLegalInterest,
  readCaseInterestTypeSource,
} from '../../../common/case-interest-type-source';
import { sentetikOran } from '../../template-engine/__tests__/sentetik-oran';

// Soru 6-A: bu dosyanın konusu faiz oranı değildir; oran doğrulanmış sayılır. Kapalı durum: interest-rate-unverified spec'i.
jest.mock('../../template-engine/verified-interest-rate', () => ({ verifiedInterestRate: async ({ type }: { type: string }) => (type === 'TICARI' ? 48 : 24) }));

const STOP = '__STOP_AFTER_CASE_CREATE__';

function createHarness() {
  const stub = {} as any;
  const service = new CaseService(stub, stub, stub, stub, stub, stub, stub, stub, stub, stub);
  const caseCreate = jest.fn(async (_args: any) => {
    throw new Error(STOP);
  });
  (service as any).validateSubCategoryRules = () => {};
  (service as any).resolveInlinePartiesInTx = jest.fn(async () => {});
  (service as any).validateDebtorOwnershipBeforeCreate = jest.fn(async () => {});
  (service as any).prisma = {
    user: { findFirst: jest.fn(async () => ({ id: 'u1' })) },
    case: { findFirst: jest.fn(async () => null) },
    $transaction: jest.fn(async (cb: any) =>
      cb({
        $queryRaw: jest.fn(async (sql: TemplateStringsArray) => sql.join('?').includes('FROM "User"') ? [{ role: 'USER' }] : []),
        executionOffice: { findUnique: jest.fn(async () => null) },
        case: { create: caseCreate },
      }),
    ),
  };
  return { service, caseCreate };
}

describe('K3-L KP-2: kaynak yardımcıları', () => {
  it('açılış kaynağı: tür istekte varsa REQUEST_EXPLICIT, yoksa SYSTEM_DEFAULT', () => {
    expect(caseInterestTypeSourceForCreate('YASAL')).toBe('REQUEST_EXPLICIT');
    expect(caseInterestTypeSourceForCreate('TICARI')).toBe('REQUEST_EXPLICIT');
    expect(caseInterestTypeSourceForCreate(undefined)).toBe('SYSTEM_DEFAULT');
    expect(caseInterestTypeSourceForCreate(null)).toBe('SYSTEM_DEFAULT');
    expect(caseInterestTypeSourceForCreate('')).toBe('SYSTEM_DEFAULT');
  });

  it('okuma: kayıt yoksa ya da tanınmıyorsa null (eski dosya: bilinmiyor) — tahmin yok', () => {
    expect(readCaseInterestTypeSource({ interestTypeSource: 'REQUEST_EXPLICIT' })).toBe('REQUEST_EXPLICIT');
    expect(readCaseInterestTypeSource({ interestTypeSource: 'SYSTEM_DEFAULT' })).toBe('SYSTEM_DEFAULT');
    expect(readCaseInterestTypeSource(null)).toBeNull();
    expect(readCaseInterestTypeSource({})).toBeNull();
    expect(readCaseInterestTypeSource({ interestTypeSource: 'USER' })).toBeNull();
    expect(readCaseInterestTypeSource(['REQUEST_EXPLICIT'])).toBeNull();
    expect(isExplicitCaseInterestType({ interestTypeSource: 'SYSTEM_DEFAULT' })).toBe(false);
  });

  it('teyitsiz varsayılan yalnız YASAL için: başka tür varsayılandan gelemez', () => {
    expect(isUnconfirmedDefaultLegalInterest('YASAL', null)).toBe(true);
    expect(isUnconfirmedDefaultLegalInterest('YASAL', { interestTypeSource: 'SYSTEM_DEFAULT' })).toBe(true);
    expect(isUnconfirmedDefaultLegalInterest('YASAL', { interestTypeSource: 'REQUEST_EXPLICIT' })).toBe(false);
    expect(isUnconfirmedDefaultLegalInterest('TICARI', null)).toBe(false);
  });
});

describe('K3-L KP-2: dosya açılışında faiz türü kaynağı yazılır', () => {
  it('tür istekte yok → YASAL varsayılanı yazılır ama kaynağı SYSTEM_DEFAULT (kesin tercih değil)', async () => {
    const { service, caseCreate } = createHarness();
    await expect(service.create('tenant-1', { fileNumber: 'F-1', type: 'GENERAL_EXECUTION' } as any, 'user-1')).rejects.toThrow(STOP);

    const data = caseCreate.mock.calls[0][0].data;
    expect(data.interestType).toBe('YASAL');
    expect(data.metadata).toEqual({ interestTypeSource: 'SYSTEM_DEFAULT' });
  });

  it.each(['YASAL', 'TICARI', 'SABIT'])('tür istekte açıkça %s → kaynağı REQUEST_EXPLICIT', async (interestType) => {
    const { service, caseCreate } = createHarness();
    await expect(
      service.create('tenant-1', { fileNumber: 'F-2', type: 'GENERAL_EXECUTION', interestType } as any, 'user-1'),
    ).rejects.toThrow(STOP);

    const data = caseCreate.mock.calls[0][0].data;
    expect(data.interestType).toBe(interestType);
    expect(data.metadata).toEqual({ interestTypeSource: 'REQUEST_EXPLICIT' });
  });
});

describe('K3-L TK-13 (yeni dosya kısmı): şablon açıkça seçilmiş YASAL\'ı TİCARİ ile ezmez', () => {
  const determine = (record: Record<string, unknown>) => 
    filingInterestOf({} as any, sentetikOran(), 't1', { id: 'c1', ...record }, { filingDate: '2026-08-15', totals: { principal: 1000, interest: 0, fees: 0, total: 1000, currency: 'TRY' } })
      .catch((error) => { throw error.toHttp?.('Belge üretilmedi') ?? error; });
  // Kayıtlı dosyada `subCategory` yalnız GENEL / NAFAKA / DOVIZ / KIRA / CEZA olabilir; şablonu TİCARİ'ye düşüren dosya
  // TÜRÜDÜR (CHECK / BOND). Fikstür gerçek değer taşır (önceki 'CEK' değeri veritabanında bulunamaz).
  const CEK_CASE = { type: 'CHECK', subCategory: 'GENEL', currency: 'TRY', interestType: 'YASAL' };

  it('çek dosyası + açıkça seçilmiş YASAL → şablon YASAL kullanır (önceden TİCARİ)', async () => {
    const info = await determine({ ...CEK_CASE, metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } });
    expect(info).toMatchObject({ type: 'YASAL', rate: 24 });
  });

  // Beklenti değişti (K-09): türü seçilmemiş kambiyo dosyasında ticari faiz tahmin edilmez, belge durur ve seçim istenir.
  const secimIstenir = { response: { code: 'INTEREST_RATE_UNAVAILABLE', reason: 'INTEREST_UNRESOLVED', message: expect.stringContaining('faiz türünü seçin') } };

  it('çek dosyası + kaynağı bilinmeyen eski YASAL → tür tahmin edilmez, seçim istenir; dosya kaydı değişmez', async () => {
    const record = { ...CEK_CASE, metadata: null };
    await expect(determine(record)).rejects.toMatchObject(secimIstenir);
    expect(record.interestType).toBe('YASAL');
  });

  it('çek dosyası + sistem varsayılanı YASAL → kesin tercih sayılmaz, seçim istenir', async () => {
    await expect(determine({ ...CEK_CASE, metadata: { interestTypeSource: 'SYSTEM_DEFAULT' } })).rejects.toMatchObject(secimIstenir);
  });

  it('senet dosyası (BOND) da aynı kurala tabidir', async () => {
    const bond = { ...CEK_CASE, type: 'BOND' };
    await expect(determine({ ...bond, metadata: null })).rejects.toMatchObject(secimIstenir);
    expect(await determine({ ...bond, metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } })).toMatchObject({ type: 'YASAL' });
  });

  it('fatura dosyası ETKİLENMEZ: sihirbaz faturayı GENEL alt kategoriyle yazar; kaynağı bilinmeyen YASAL şablonda da YASAL kalır', async () => {
    const fatura = { type: 'GENERAL_EXECUTION', subCategory: 'GENEL', currency: 'TRY', interestType: 'YASAL', metadata: null };
    expect(await determine(fatura)).toMatchObject({ type: 'YASAL', rate: 24 });
  });

  // Beklenti değişti (owner 25.12.2026, "Oran bulunamazsa belge üretimini durdur"): dosya düzeyi SABIT türünün oranı kayıtlı
  // değildir; önceden belgeye yasal oran basılıyordu. Tür yine ezilmez, belge durur.
  it('YASAL dışı tür her zaman kayıttaki gibi: TICARI korunur; oranı yazılmamış SABIT başka orana çevrilmez, belge durur', async () => {
    expect(await determine({ type: 'GENERAL_EXECUTION', subCategory: 'GENEL', currency: 'TRY', interestType: 'TICARI', metadata: null })).toMatchObject({ type: 'TICARI', rate: 48 });
    await expect(determine({ ...CEK_CASE, interestType: 'SABIT', metadata: null })).rejects.toMatchObject({
      response: { code: 'INTEREST_RATE_UNAVAILABLE', reason: 'FIXED_RATE_REQUIRED' },
    });
  });
});
