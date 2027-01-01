import type { EngineAccount } from '../../interest-engine/engine-account/engine-account';
import { filingRequestChanges, interestRequestOf } from '../last-filing-request';

/** Soru 12-A: ödeme emri son üretilen takip talebinden farklı alacak yazmaz. Değerler sentetik. */
describe('son takip talebinden sonra değişen alacak', () => {
  const hesap = (satir: object = {}, hesapGunu = '2026-08-16'): EngineAccount => ({
    hesapGunu,
    paraBirimleri: [{
      paraBirimi: 'TRY', asilAlacak: 777.43, takipOncesiFaiz: 6.6, masrafVeFeri: 61.17, borcaSayilanTahsilat: 0, kalanBorc: 845.2,
      donemler: [{ asama: 'TAKIP_ONCESI', oranYuzde: 24, matrah: 777.43 }, { asama: 'TAKIP_SONRASI', oranYuzde: 31, matrah: 777.43 }], ...satir,
    }],
  }) as unknown as EngineAccount;

  it('tahsilat, kalan borç ve takip öncesi oran dönemi takipte istenen alacağı değiştirmez; kayan nokta artığı fark değildir', () => {
    expect(filingRequestChanges(hesap(), hesap({ asilAlacak: 777.4300000001, borcaSayilanTahsilat: 100, kalanBorc: 745.2, donemler: [{ asama: 'TAKIP_SONRASI', oranYuzde: 31, matrah: 677.43 }] }))).toEqual([]);
  });

  it.each([
    ['asıl alacak', { asilAlacak: 777.44 }], ['işlemiş faiz', { takipOncesiFaiz: 0 }], ['masraf ve yan alacak', { masrafVeFeri: 0 }],
    ['faiz oranı', { donemler: [{ asama: 'TAKIP_SONRASI', oranYuzde: 9, matrah: 777.43 }] }], ['para birimi', { paraBirimi: 'USD' }],
  ])('%s farkı yazılır', (alan, satir) => {
    const farklar = filingRequestChanges(hesap(), hesap(satir));
    expect(farklar.length).toBeGreaterThan(0);
    for (const fark of farklar) expect(fark).toContain(alan);
  });

  it('takip günü değiştiyse yalnız o yazılır; bilinmeyen tutar sıfır sayılıp fark üretilmez', () => {
    expect(filingRequestChanges(hesap(), hesap({ asilAlacak: 1 }, '2026-07-21'))).toEqual(['takip günü (takip talebi: 15.08.2026; bugün: 20.07.2026)']);
    expect(filingRequestChanges(hesap({ takipOncesiFaiz: null }), hesap())).toEqual([]);
  });

  describe('faiz isteği', () => {
    const dosya = { caseDate: '2026-08-15T00:00:00.000Z', interestType: 'YASAL' };
    const kalem = (alan: object = {}) => ({ itemType: 'PRINCIPAL', status: 'ACTIVE', isVirtual: false, currency: 'TRY', demandedAmount: '100.00', interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: null, ...alan });
    const faizsiz = (alan: object = {}) => kalem({ interestAccrualStatus: 'NO_INTEREST', interestType: null, interestTypeCode: null, ...alan });
    const avans = { interestType: 'TICARI', interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' };
    const fark = (once: unknown, simdi: unknown, [a, b] = [hesap(), hesap()]) => filingRequestChanges(a, b, { before: interestRequestOf(dosya, once), now: interestRequestOf(dosya, simdi) });

    it('faizin istendiği kalemler yer değiştirirse ya da biri sonradan faizli olursa toplamlar aynı kalsa da yazılır', () => {
      expect(fark([kalem(), faizsiz({ demandedAmount: 250 })], [faizsiz(), kalem({ demandedAmount: 250 })])).toEqual(['faiz isteği (takip talebi: 100,00 TRY için yasal faiz (3095 s.K. m.1); bugün: 250,00 TRY için yasal faiz (3095 s.K. m.1))']);
      expect(fark([kalem(), kalem({ ...avans, demandedAmount: 250 })], [kalem(avans), kalem({ demandedAmount: 250 })])).toHaveLength(1);
      expect(fark([faizsiz(), faizsiz()], [faizsiz(), kalem()])).toEqual(['faiz isteği (takip talebi: faiz istenmiyor; bugün: yasal faiz (3095 s.K. m.1))']);
    });

    it('hesabın göremediği sabit oran farkı yazılır: başlangıcı takipten sonra olan ya da oranları yer değiştiren kalem', () => {
      const akdi = (interestRate: unknown, alan: object = {}) => kalem({ interestType: 'SABIT', interestTypeCode: 'CONTRACTUAL', interestRate, ...alan });
      const sonra = { interestStartDate: '2026-09-20T00:00:00.000Z' };
      expect(fark([akdi('10', sonra)], [akdi(20, sonra)])).toEqual([expect.stringMatching(/^faiz isteği \(takip talebi: 100,00 TRY \(%10\) için .+, 20\.09\.2026 gününden; bugün: 100,00 TRY \(%20\) için /)]);
      expect(fark([akdi(10), akdi(20, { demandedAmount: 250 })], [akdi(20), akdi(10, { demandedAmount: 250 })])).toHaveLength(1);
      expect(fark([akdi('10.0000', sonra)], [akdi(10, sonra)])).toEqual([]);
    });

    it('yalnız tutar değiştiyse aynı fark faiz satırıyla ikinci kez yazılmaz', () => {
      expect(fark([kalem()], [kalem({ demandedAmount: 200 })], [hesap(), hesap({ asilAlacak: 877.43 })])).toEqual([expect.stringContaining('asıl alacak')]);
    });

    it('faiz durumu tutulmamış kayıt bilinmiyor demektir; aynı isteğin başka yazılışı, iptal edilen ve sanal kalem fark değildir', () => {
      const { interestAccrualStatus: _durum, ...eski } = kalem();
      for (const once of [undefined, null, {}, [], [eski]]) expect(fark(once, [faizsiz()])).toEqual([]);
      const ayni = [
        kalem({ interestTypeCode: null }), kalem({ interestType: null }), kalem({ interestAccrualStatus: 'UNKNOWN', interestType: null, interestTypeCode: null }),
        kalem({ interestStartDate: '2026-08-15T00:00:00.000Z' }), kalem({ interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }),
      ];
      for (const simdi of ayni) expect(fark([kalem()], [simdi, kalem({ ...avans, status: 'CANCELLED' }), kalem({ ...avans, isVirtual: true })])).toEqual([]);
    });
  });
});
