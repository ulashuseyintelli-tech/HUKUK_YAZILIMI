import { cardClaimConflict } from '../card-claim-conflict';

/** Owner kararı 31.12.2026, soru 28-A: kart ile kalem çelişirse sessiz tercih yapılmaz. Kayıtlı karar farkı açıklıyorsa çelişki yoktur. */
const ACIK = { metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } };
const kalem = (extra: object = {}) => ({ itemType: 'PRINCIPAL', amount: 777.43, demandedAmount: 777.43, currency: 'TRY', status: 'ACTIVE', ...extra });
const satir = (extra: object = {}) => ({ id: 'd1', type: 'PRINCIPAL', amount: 777.43, currency: 'TRY', ...extra });

describe('kartın asıl alacağı', () => {
  it.each<[string, object, object[], object[]]>([
    ['kart boş', {}, [], [kalem()]],
    ['aynı tutar', { principalAmount: '777.43' }, [], [kalem()]],
    ['iki kalemin toplamı', { principalAmount: 1000 }, [], [kalem(), kalem({ amount: 222.57, demandedAmount: 222.57 })]],
    ['feragat edilen kalem', { principalAmount: 1000 }, [], [kalem(), kalem({ amount: 222.57, demandedAmount: 222.57, status: 'WAIVED' })]],
    ['kalemin bir kısmı isteniyor', { principalAmount: 1000 }, [], [kalem({ amount: 1000 })]],
    ['kira satırı karta toplanmaz', { principalAmount: 777.43 }, [satir(), satir({ id: 'd2', type: 'KIRA', amount: 50 })], []],
    ['masraf asıl alacak değildir', { principalAmount: 777.43 }, [], [kalem(), kalem({ itemType: 'EXPENSE', amount: 61.17, demandedAmount: 61.17 })]],
    ['kalemlerin hepsi iptal: başka kapı durdurur', { principalAmount: 900 }, [], [kalem({ status: 'CANCELLED' })]],
  ])('%s: çelişki yok', (_ad, card, dues, items) => expect(cardClaimConflict(card, dues, items)).toBeUndefined());

  it.each<[string, object[], object[]]>([['kalem', [], [kalem()]], ['satır', [satir()], []], ['sanal kalem sayılmaz', [], [kalem(), kalem({ amount: 122.57, demandedAmount: 122.57, isVirtual: true })]]])('%s farklı: iki tutarı da söyler', (_ad, dues, items) => {
    const message = cardClaimConflict({ principalAmount: 900 }, dues, items);
    for (const part of ['900,00 TL', '777,43 TL']) expect(message).toContain(part);
  });
});

describe('kartın faiz türü', () => {
  const sonuc = (card: object, ...items: object[]) => cardClaimConflict({ ...ACIK, ...card }, [], items.map(kalem));
  it('açık seçim hiçbir kalemde yoksa çelişkidir', () => expect(sonuc({ interestType: 'YASAL' }, { interestTypeCode: 'CONTRACTUAL' })).toContain('Akdi Faiz'));
  it.each<[string, object, object[]]>([
    ['bir kalem kartın türünde', { interestType: 'YASAL' }, [{ interestTypeCode: 'CONTRACTUAL' }, { interestType: 'YASAL' }]],
    ['türü yazılmamış kalem kartı izler', { interestType: 'TICARI' }, [{}]],
    ['faiz istenmeyen kalem', { interestType: 'TICARI' }, [{ interestType: 'YASAL', interestAccrualStatus: 'NO_INTEREST' }]],
    ['sözleşme oranı kartta "sabit" seçilir', { interestType: 'SABIT' }, [{ interestTypeCode: 'CONTRACTUAL' }]],
    ['TTK 1530 kartta "ticari" seçilir', { interestType: 'TICARI' }, [{ interestTypeCode: 'TTK_1530' }]],
    ['mevduat faizinin kartta karşılığı yok', { interestType: 'YASAL' }, [{ interestTypeCode: 'MEVDUAT_TL_KAMU' }]],
    ['seçim açık değil', { interestType: 'TICARI', metadata: { interestTypeSource: 'SYSTEM_DEFAULT' } }, [{ interestType: 'YASAL' }]],
    ['dövizli dosya', { interestType: 'YASAL', currency: 'USD' }, [{ interestTypeCode: 'CONTRACTUAL', currency: 'USD' }]],
  ])('%s: çelişki yok', (_ad, card, items) => expect(sonuc(card, ...items)).toBeUndefined());
});
