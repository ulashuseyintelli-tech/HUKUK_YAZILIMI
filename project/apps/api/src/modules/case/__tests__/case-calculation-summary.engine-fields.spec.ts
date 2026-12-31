import type { EngineAccount, EngineAccountCurrency } from '../../interest-engine/engine-account/engine-account';
import { unavailableEngineAccount } from '../../interest-engine/engine-account/engine-account';
import { buildCalculationSummaryCurrencyStatus } from '../case-calculation-summary-currency';
import { engineFieldsOf } from '../case-calculation-summary.engine-fields';

const row = (o: Partial<EngineAccountCurrency>): EngineAccountCurrency => ({
  paraBirimi: 'TRY', durum: 'HESAPLANDI', gerekceler: [], nedenler: [], asilAlacak: 1000, takipOncesiFaiz: 11, takipSonrasiFaiz: 22, toplamFaiz: 33, masrafVeFeri: 44,
  toplamBorc: 1077, borcaSayilanTahsilat: 7, borcuAsanTahsilat: 0, sonrakiTahsilat: 0, kayitliFaizDahil: 0, kayitliFaizHaric: 0,
  kalanAnapara: 993, kalanFaiz: 33, kalanBorc: 1070, donemler: [], cevrilenOdemeler: [], uyarilar: [], ...o,
});
const stopped = (paraBirimi = 'TRY') => row({
  paraBirimi, durum: 'HESAPLANMADI', gerekceler: ['Asıl alacağın faizi hesaplanamadı.'], takipOncesiFaiz: null, takipSonrasiFaiz: null, toplamFaiz: null,
  toplamBorc: null, kalanAnapara: null, kalanFaiz: null, kalanBorc: null,
});
const account = (...paraBirimleri: EngineAccountCurrency[]): EngineAccount => ({ ...unavailableEngineAccount('2026-12-28'), durum: 'HESAPLANDI', gerekceler: [], paraBirimleri });
const stored = (currency = 'TRY') => ({
  asilAlacak: 1000, tazminat: 100, komisyon: 3, tahsilOranlari: [{ oran: 0, label: '0', tutar: 9999 }, { oran: 0.1, label: '10', tutar: 9999 }],
  paraBirimiDurumu: buildCalculationSummaryCurrencyStatus({ caseCurrency: currency, principalAmounts: [{ amount: 1000, currency }], penaltyAmounts: [], collectionAmounts: [], heldAmounts: [] }),
});

describe('hesap özetinin düz alanları motor hesabından', () => {
  // Oran satırı: 1077 + takip tutarı 1114 x 0,1 (takip sonrası faiz harç matrahına girmez; 492 s. Kanun m.20)
  it('motor çalışıyorsa faiz, toplam ve kalan motorun satırıdır; eski tarife toplamı kalmaz', () => {
    expect(engineFieldsOf(stored(), account(row({})))).toEqual({
      asilAlacak: 1000, takipOncesiFaiz: 11, takipSonrasiFaiz: 22, takipTutari: 1114, toplamBorc: 1077, sonBorc: 1070, kalanBorc: 1070, kalanAnapara: 993,
      tahsilOranlari: [{ oran: 0, label: '0', tutar: 1077 }, { oran: 0.1, label: '10', tutar: 1188.4 }], hesaplanamamaNedeni: null,
    });
  });

  it('kalan borç gerçekten sıfırsa sıfır yazılır; boş sayılmaz', () => {
    expect(engineFieldsOf(stored(), account(row({ kalanBorc: 0, kalanAnapara: 0 })))).toMatchObject({ kalanBorc: 0, sonBorc: 0, kalanAnapara: 0, hesaplanamamaNedeni: null });
  });

  it.each([
    ['motor hesabı durdurdu', account(stopped()), 'Asıl alacağın faizi hesaplanamadı.'],
    ['hesap servisi yanıt vermedi', unavailableEngineAccount('2026-12-28'), 'Faiz motoru yanıt vermedi'],
    ['motorun bu para biriminde satırı yok', account(row({ paraBirimi: 'USD' })), 'okunamadı'],
  ])('%s: tutar boş, neden dolu', (_ad, engine, neden) => {
    const fields = engineFieldsOf(stored(), engine);
    expect(fields).toMatchObject({ asilAlacak: 1000, takipOncesiFaiz: null, takipSonrasiFaiz: null, takipTutari: null, toplamBorc: null, sonBorc: null, kalanBorc: null, kalanAnapara: null });
    expect(fields.tahsilOranlari.map((x) => x.tutar)).toEqual([null, null]);
    expect(fields.hesaplanamamaNedeni).toContain(neden);
  });

  it('dövizli dosyada TL tarifesiyle birleşen toplam alanları boş ve nedeni yazılıdır; alacak tarafı kendi para biriminde dolar', () => {
    const fields = engineFieldsOf(stored('USD'), account(row({ paraBirimi: 'USD' })));
    expect(fields).toMatchObject({ takipSonrasiFaiz: 22, kalanAnapara: 993, toplamBorc: null, kalanBorc: null });
    expect(fields.hesaplanamamaNedeni).toContain('USD cinsindendir');
  });
});
