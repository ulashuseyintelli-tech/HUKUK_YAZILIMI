import { describe, expect, it } from 'vitest';
import { draftDebtorOf, freshlySavedDebtors, REGISTERED_ADDRESS_ON_OPENING, withSavedDebtors } from '../lib/draft-debtors';
import { DebtorRole, DebtorType, NotificationMode, type CaseDebtor, type Debtor } from '../types/debtor';

/** FINAL-R04 (sihirbaz, 2. tur): taslak takip talebinde borçlunun adı ve seçili adresi sessizce boş kalıyordu. */
const adres = (id: string, isPrimary = false) => ({ id, street: `Sentetik Sokak ${id}`, city: 'Ankara', district: 'Çankaya', isPrimary });
const kayit = (extra: Partial<Debtor> = {}): Debtor =>
  ({ id: 'd1', type: DebtorType.INDIVIDUAL, name: 'Sentetik Borçlu', tckn: '10000000146', debtorAddresses: [adres('a1', true), adres('a2')], ...extra }) as Debtor;
const satir = (extra: Partial<CaseDebtor> = {}): CaseDebtor =>
  ({ debtorId: 'd1', role: DebtorRole.ASIL_BORCLU, notificationMode: NotificationMode.NORMAL, prepareNotification: true, ...extra });

describe('taslak belgenin borçlu bilgisi', () => {
  it('seçili adres yazılır (ana adres değil)', () => {
    expect(draftDebtorOf(satir({ selectedAddressId: 'a2' }), [kayit()])).toMatchObject({
      name: 'Sentetik Borçlu', identityNo: '10000000146', address: 'Sentetik Sokak a2', city: 'Ankara', district: 'Çankaya', addressNotice: undefined,
    });
  });

  it('seçim yoksa dosya açılınca basılacak adres yazılır: ana adres, o da yoksa ilk adres', () => {
    expect(draftDebtorOf(satir(), [kayit()]).address).toBe('Sentetik Sokak a1');
    expect(draftDebtorOf(satir(), [kayit({ debtorAddresses: [adres('a5'), adres('a6')] })]).address).toBe('Sentetik Sokak a5');
  });

  it('sihirbazda yeni eklenen borçlu sayfa listesinde yoksa da adı ve adresiyle yazılır', () => {
    expect(draftDebtorOf(satir({ debtor: kayit(), selectedAddressId: 'a2' }), [])).toMatchObject({ name: 'Sentetik Borçlu', address: 'Sentetik Sokak a2' });
  });

  it('kapsam dışı kayıtlı borçlu: kullanıcının yazdığı ad ve numara yazılır; kayıtlı adresin sonra geleceği söylenir', () => {
    const typed = { id: 'kimlik-ref:x', type: DebtorType.INDIVIDUAL, name: 'Yazılan Ad', identityNo: '10000000146' } as Debtor;
    expect(draftDebtorOf(satir({ debtorId: 'kimlik-ref:x', identityNo: '10000000146', debtor: typed }), [])).toMatchObject({
      name: 'Yazılan Ad', identityNo: '10000000146', address: '', addressNotice: REGISTERED_ADDRESS_ON_OPENING,
    });
    // DETSİS numarası vergi numarası diye basılmaz.
    const kurum = { ...typed, type: DebtorType.PUBLIC_INSTITUTION, identityNo: '12345678' } as Debtor;
    expect(draftDebtorOf(satir({ debtorId: 'kimlik-ref:x', identityNo: '12345678', debtor: kurum }), [])).toMatchObject({ identityNo: '', taxNo: '' });
  });

  it('adresi olmayan borçluda adres boş kalır ve belge notu üretilmez (eksik ekranda söylenir)', () => {
    expect(draftDebtorOf(satir(), [kayit({ debtorAddresses: [] })])).toMatchObject({ address: '', addressNotice: undefined });
  });
});

describe('sihirbazda kaydedilen borçlu', () => {
  it('yalnız kartı yenilenen kayıtlı borçlu döner; başvuru (kimlik-ref) ve değişmeyen kart dönmez', () => {
    const eski = kayit(); const yeni = kayit({ debtorAddresses: [adres('a9')] });
    const once = [satir({ debtor: eski })];
    expect(freshlySavedDebtors(once, [satir({ debtor: eski, role: DebtorRole.MUTESELSIL_KEFIL })])).toEqual([]);
    expect(freshlySavedDebtors(once, [satir({ debtor: yeni }), satir({ debtorId: 'kimlik-ref:x', debtor: kayit({ id: 'kimlik-ref:x' }) })])).toEqual([yeni]);
  });

  it('eldeki listede satırı yeniler, yoksa ekler', () => {
    const yeni = kayit({ debtorAddresses: [adres('a9')] });
    expect(withSavedDebtors([kayit(), kayit({ id: 'd2' })], [yeni]).map((d) => [d.id, d.debtorAddresses?.length])).toEqual([['d1', 1], ['d2', 2]]);
    expect(withSavedDebtors([], [yeni])).toEqual([yeni]);
  });
});
