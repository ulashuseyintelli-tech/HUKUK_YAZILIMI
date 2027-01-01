import type { EngineAccount } from '../../interest-engine/engine-account/engine-account';
import { filingBasisChanges, filingBasisOf, filingRequestChanges, fxRequestOf, interestRequestOf, requestedClaimsOf } from '../last-filing-request';
import { filingRequestDifferences, isFilingRequest, type FilingRequest } from '../filing-request';

/** Soru 12-A: ödeme emri son üretilen takip talebinden farklı alacak yazmaz. Değerler sentetik. */
describe('belgeye basılan isteğin karşılaştırılması', () => {
  const faiz = (ek: object = {}) => ({ tutar: 1000, paraBirimi: 'TRY', tur: 'LEGAL_3095', oranlar: [{ oran: 24 }], baslangic: '2026-08-15', ...ek });
  const kalem = (ek: object = {}) => ({ tur: 'PRINCIPAL', tutar: 1000, paraBirimi: 'TRY', ozet: 'a', faiz: faiz(), ...ek });
  const istek = (kalemler: object[], ek: object = {}) => ({ surum: 2, takipGunu: '2026-08-15', yol: 'ilamsız takip, HACİZ', kalemler, toplam: { tutar: 1000, paraBirimi: 'TRY' }, ...ek }) as unknown as FilingRequest;
  const iki = [kalem({ ozet: 'a', vade: '2026-05-01' }), kalem({ ozet: 'b' })];

  it.each<[string, FilingRequest, FilingRequest]>([
    ['kalemlerin sırası', istek(iki), istek([...iki].reverse())],
    ['yalnız açıklama', istek([kalem()]), istek([kalem({ ozet: 'z' })])],
    ['yolun ve dayanak belgenin yazım biçimi', istek([kalem()], { dayanak: { 'dayanak belge': 'Mahkeme ilamı, 1. Asliye' } }), istek([kalem()], { yol: 'İLAMSIZ  takip, HACİZ', dayanak: { 'dayanak belge': 'mahkeme İLAMI, 1.asliye' } })],
    ['boş vadenin yazılması', istek(iki), istek([iki[0], kalem({ ozet: 'b', vade: '2026-06-01' })])],
    ['aynı açıklamalı kalemlerden boş vadenin yazılması', istek([kalem({ vade: '2026-05-01' }), kalem()]), istek([kalem({ vade: '2026-06-01' }), kalem({ vade: '2026-05-01' })])],
    ['aynı açıklamaya bir satırın daha eklenmesi ya da çıkması', istek([kalem({ ozet: 'a' }), kalem({ ozet: 'b', tutar: 5 }), kalem({ ozet: 'b' })]), istek([kalem({ ozet: 'a' }), kalem({ ozet: 'a', tutar: 5 }), kalem({ ozet: 'b' })])],
    ['düzenleyeni belirsiz çekte düzenleyenin yazılması', istek([kalem()], { tazminatSorumlulari: [[]], tazminatOlasi: ['x'] }), istek([kalem()], { tazminatSorumlulari: [['x']] })],
    ['bilinen düzenleyenin yanına borçlu eklenince belirsizleşmesi', istek([kalem()], { tazminatSorumlulari: [['x', 'y']] }), istek([kalem()], { tazminatSorumlulari: [[]], tazminatOlasi: ['x', 'y', 'z'] })],
    ['çeklerden birinin düzenleyeninin yazılması', istek([kalem()], { tazminatSorumlulari: [[], ['x']], tazminatOlasi: ['y'] }), istek([kalem()], { tazminatSorumlulari: [['x'], ['y']] })],
    ['öteki senetlerin sırası ve boş alanının tamamlanması', istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [{ tur: 'SENET', tutar: 5 }, { tur: 'SENET', tutar: 5, vade: '2026-08-01' }] }), istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [{ tur: 'SENET', tutar: 5, vade: '2026-08-01' }, { tur: 'SENET', tutar: 5, vade: '2026-09-01' }] })],
    ['kesin olmayan sorumlulardan birinin çıkması', istek([kalem()], { tazminatSorumlulari: [['x'], ['y']], tazminatOlasi: ['x', 'y'] }), istek([kalem()], { tazminatSorumlulari: [['x']] })],
    ['ilk senedin silinip aynısının girilmesi', istek([kalem()], { senet: { tur: 'SENET', no: '1' }, digerSenetler: [{ tur: 'SENET', no: '2' }] }), istek([kalem()], { senet: { tur: 'SENET', no: '2' }, digerSenetler: [{ tur: 'SENET', no: '1' }] })],
    ['boş vadesi öteki kalemin vadesiyle dolan kalemin açıklamasının da düzeltilmesi', istek([kalem({ ozet: 'b' }), kalem({ ozet: 'a', vade: '2026-08-01' })]), istek([kalem({ ozet: 'z', vade: '2026-08-01' }), kalem({ ozet: 'a', vade: '2026-08-01' })])],
    ['öteki senetleri basmayan biçim', istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [{ tur: 'SENET', tutar: 5 }] }), istek([kalem()], { senet: { tur: 'SENET' } })],
    ['tazminat bilgisi yalnız bir tarafta', istek([kalem()], { tazminatSorumlulari: [['x']] }), istek([kalem()])],
  ])('fark değildir: %s', (_ad, once, bugun) => {
    expect(filingRequestDifferences(once, bugun)).toEqual([]);
  });

  it.each<[string, FilingRequest, FilingRequest, string]>([
    ['vadesi olan kalemin vadesi', istek(iki), istek([kalem({ ozet: 'a', vade: '2026-05-02' }), iki[1]]), 'alacak kalemi (takip talebi: Asıl Alacak (01.05.2026) 1.000,00 TRY; bugün: Asıl Alacak (02.05.2026) 1.000,00 TRY)'],
    ['faizin bitişi', istek([kalem()]), istek([kalem({ faiz: faiz({ bitis: '2026-12-01' }) })]), 'gününe kadar'],
    ['vadeden istenen faiz', istek([kalem()]), istek([kalem({ faiz: faiz({ baslangic: null }) })]), 'vadesinden'],
    ['değişken oran', istek([kalem()]), istek([kalem({ faiz: faiz({ oranlar: [{ oran: 31 }] }) })]), 'faiz oranı (takip talebi: %24; bugün: %31)'],
    ['yalnız toplam', istek([kalem()]), istek([kalem()], { toplam: { tutar: 1100, paraBirimi: 'TRY' } }), 'istenen toplam (takip talebi: 1.000,00 TRY; bugün: 1.100,00 TRY)'],
    ['takip günü', istek([kalem()]), istek([kalem({ tutar: 5 })], { takipGunu: '2026-08-16' }), 'takip günü (takip talebi: 15.08.2026; bugün: 16.08.2026)'],
    ['tazminattan sorumlu borçlu', istek([kalem()], { tazminatSorumlulari: [['x']] }), istek([kalem()], { tazminatSorumlulari: [['x', 'y']] }), 'çek tazminatından sorumlu tutulan borçlu'],
    ['düzenleyenin başka kişi olması', istek([kalem()], { tazminatSorumlulari: [['x']] }), istek([kalem()], { tazminatSorumlulari: [['y']] }), 'çek tazminatından sorumlu tutulan borçlu'],
    ['bilinen düzenleyenin artık düzenleyen olamaması', istek([kalem()], { tazminatSorumlulari: [['x']] }), istek([kalem()], { tazminatSorumlulari: [[]], tazminatOlasi: ['y'] }), 'çek tazminatından sorumlu tutulan borçlu'],
    ['belirsiz çekte hiç anılmayan kişinin sorumlu olması', istek([kalem()], { tazminatSorumlulari: [[]], tazminatOlasi: ['x'] }), istek([kalem()], { tazminatSorumlulari: [['y']] }), 'çek tazminatından sorumlu tutulan borçlu'],
    ['kesin olmayan sorumlunun yerine kimsenin kalmaması', istek([kalem()], { tazminatSorumlulari: [['x']], tazminatOlasi: ['x'] }), istek([kalem()], { tazminatSorumlulari: [[]] }), 'çek tazminatından sorumlu tutulan borçlu'],
    ['öteki senedin tutarı', istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [{ tur: 'SENET', tutar: 5 }] }), istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [{ tur: 'SENET', tutar: 6 }] }), 'senet ya da çek listesi'],
    ['ikinci senedin silinmesi', istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [{ tur: 'SENET', tutar: 5 }] }), istek([kalem()], { senet: { tur: 'SENET' }, digerSenetler: [] }), 'senet ya da çek listesi'],
    ['oranların yer değiştirirken üçüncü kalemin aynı açıklamayı alması', istek([kalem({ ozet: 'a' }), kalem({ ozet: 'b', faiz: faiz({ oranlar: [{ oran: 31 }] }) }), kalem({ ozet: 'b', tutar: 5 })]), istek([kalem({ ozet: 'a', faiz: faiz({ oranlar: [{ oran: 31 }] }) }), kalem({ ozet: 'b' }), kalem({ ozet: 'a', tutar: 5 })]), 'hangi kalemin ne kadar'],
    ['oranların eşit tutarlı kalemler arasında yer değiştirmesi', istek([kalem({ ozet: 'a' }), kalem({ ozet: 'b', faiz: faiz({ oranlar: [{ oran: 31 }] }) })]), istek([kalem({ ozet: 'a', faiz: faiz({ oranlar: [{ oran: 31 }] }) }), kalem({ ozet: 'b' })]), 'hangi kalemin ne kadar'],
  ])('farktır, bir kez yazılır: %s', (_ad, once, bugun, beklenen) => {
    expect(filingRequestDifferences(once, bugun)).toEqual([expect.stringContaining(beklenen)]);
  });

  it('kayıtta istek yoksa ya da eski biçimdeyse yapısal karşılaştırma yapılmaz', () => {
    expect([undefined, null, {}, { 'takip yolu': 'ilamsız takip, HACİZ' }, { surum: 1, kalemler: [] }].some(isFilingRequest)).toBe(false);
    expect(isFilingRequest(istek([]))).toBe(true);
  });
});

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

  describe('döviz talep bilgisi', () => {
    const bos = { before: null, now: null };
    const dosya = (alan: object = {}) => ({ fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: '41.250000', exchangeDate: '2026-08-15T00:00:00.000Z', fxRateSource: 'Bülten 1', fxTlEquivalent: '41250.00', ...alan });
    const usd = [{ itemType: 'PRINCIPAL', status: 'ACTIVE', isVirtual: false, currency: 'USD', demandedAmount: 1000 }];
    const fark = (once: object, simdi: object, kalemler: unknown = usd, [a, b] = [hesap(), hesap()]) => filingRequestChanges(a, b, bos, bos, { before: fxRequestOf(once, kalemler), now: fxRequestOf(simdi, kalemler) });

    it.each([
      ['kur', { fxRate: 50, fxTlEquivalent: 50_000 }, 'kur (takip talebi: 41,2500 TL; bugün: 50,0000 TL)'],
      ['kur türü', { fxRateType: 'DOVIZ_SATIS' }, 'kur türü (takip talebi: efektif satış kuru; bugün: döviz satış kuru)'],
      ['kur günü', { exchangeDate: new Date('2026-08-14') }, 'kur günü (takip talebi: 15.08.2026; bugün: 14.08.2026)'],
      ['yalnız karşılık', { fxTlEquivalent: 41_250.01 }, 'Türk Lirası karşılığı (takip talebi: 41.250,00 TRY; bugün: 41.250,01 TRY)'],
    ])('%s değişirse yazılır', (_ad, alan, beklenen) => expect(fark(dosya(), dosya(alan))).toEqual([beklenen]));

    it('talep biçimi değişirse yazılır', () => expect(fark(dosya(), dosya({ fxClaimForm: 'AYNEN_ODEME' }))).toEqual([expect.stringMatching(/^döviz talep biçimi \(takip talebi: Fiilî ödeme günündeki kur; bugün: .+\)$/)]));

    it('aynı değerin başka yazılışı, kaynak metni, dövizsiz talep ve kur bilgisi tutulmamış eski kayıt fark değildir', () => {
      expect(fark(dosya(), dosya({ fxRate: 41.25, fxTlEquivalent: 41_250, exchangeDate: new Date('2026-08-15'), fxRateSource: 'Bülten 1 (TCMB)' }))).toEqual([]);
      expect(fark(dosya(), dosya({ fxRate: 50 }), [{ ...usd[0], currency: 'TRY' }])).toEqual([]);
      expect(fark({}, dosya())).toEqual([]);
    });

    it('asıl alacak değiştiyse karşılık ikinci kez yazılmaz', () => {
      expect(fark(dosya(), dosya({ fxTlEquivalent: 82_500 }), usd, [hesap(), hesap({ asilAlacak: 800 })])).toEqual([expect.stringContaining('asıl alacak')]);
    });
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

    it('bitiş gününün eklenmesi, kaldırılması ve değişmesi yazılır', () => {
      const [suresiz, aralik, haziran] = [kalem(), kalem({ interestEndDate: '2026-12-01T00:00:00.000Z' }), kalem({ interestEndDate: new Date('2027-06-01') })];
      const yasal = 'yasal faiz (3095 s.K. m.1)';
      expect(fark([suresiz], [aralik])).toEqual([`faiz isteği (takip talebi: ${yasal}; bugün: ${yasal}, 01.12.2026 gününe kadar)`]);
      expect(fark([aralik], [suresiz])).toEqual([`faiz isteği (takip talebi: ${yasal}, 01.12.2026 gününe kadar; bugün: ${yasal})`]);
      expect(fark([aralik], [haziran])).toHaveLength(1);
      expect(fark([aralik], [kalem({ interestEndDate: new Date('2026-12-01') })])).toEqual([]);
    });

    it('sözleşme oranının sonraki dönemi değişirse yazılır; aynı oranların başka yazılışı fark değildir', () => {
      const donem = (validFrom: string, validTo: string | null, annualRatePercent: number, sourceReference = 'Sentetik m. 5') => ({ kind: 'AKDI', currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference });
      const akdi = (interestRateSchedule: unknown, alan: object = {}) => kalem({ interestType: 'SABIT', interestTypeCode: 'CONTRACTUAL', interestRate: '30.0000', interestRateSchedule, ...alan });
      const iki = [donem('2026-08-15', '2026-10-31', 30), donem('2026-11-01', null, 35)];
      const altmis = [iki[0], donem('2026-11-01', null, 60)];
      expect(fark([akdi(iki)], [akdi(altmis)])).toEqual([expect.stringMatching(/^faiz isteği \(takip talebi: 100,00 TRY \(%30, 01\.11\.2026 gününden %35\) için .+; bugün: 100,00 TRY \(%30, 01\.11\.2026 gününden %60\) için /)]);
      expect(fark([akdi(null)], [akdi(iki)])).toHaveLength(1);
      expect(fark([akdi(iki)], [akdi(null)])).toHaveLength(1);
      const sonra = { interestStartDate: '2026-09-20T00:00:00.000Z' };
      expect(fark([akdi([donem('2026-08-15', null, 30)], sonra)], [akdi([donem('2026-08-15', null, 40)], sonra)])).toHaveLength(1);
      // Tek oranlı çizelge = düz oran; bölünmüş, sırası ya da kaynağı değişmiş çizelge aynı istektir
      expect(fark([akdi(null)], [akdi([donem('2026-01-01', null, 30)])])).toEqual([]);
      expect(fark([akdi(iki)], [akdi([donem('2026-12-01', null, 35), donem('2026-11-01', '2026-11-30', 35, 'Başka kaynak'), iki[0]], { interestRate: null })])).toEqual([]);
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

  describe('istenen kalemler', () => {
    const dosya = { caseDate: '2026-08-15T00:00:00.000Z' };
    const kalem = (itemType: string, tutar: unknown, alan: object = {}) => ({ itemType, status: 'ACTIVE', isVirtual: false, currency: 'TRY', demandedAmount: tutar, ...alan });
    const fark = (once: unknown, simdi: unknown, [a, b] = [hesap(), hesap()]) => filingRequestChanges(a, b, undefined, { before: requestedClaimsOf(dosya, once), now: requestedClaimsOf(dosya, simdi) });

    it('toplam aynı kalsa da bölünen ya da birleşen, türü değişen kalem ve kalemler arasında yer değiştiren tutar yazılır', () => {
      const asil = kalem('PRINCIPAL', '777.43');
      const [iki, esit] = [[kalem('PRINCIPAL', 770), kalem('PRINCIPAL', 70)], [kalem('PRINCIPAL', 420), kalem('PRINCIPAL', 420)]];
      expect(fark(iki, esit)).toEqual(['alacak kalemi (takip talebi: Asıl Alacak 770,00 TRY + 70,00 TRY; bugün: Asıl Alacak 420,00 TRY + 420,00 TRY)']);
      expect(fark(iki, [kalem('PRINCIPAL', 840)])).toEqual(['alacak kalemi (takip talebi: Asıl Alacak 770,00 TRY + 70,00 TRY; bugün: Asıl Alacak 840,00 TRY)']);
      expect(fark(iki, [...iki].reverse())).toEqual([]);
      expect(fark([asil, kalem('YARGILAMA_GIDERI', '77.00')], [asil, kalem('ATTORNEY_FEE', 77)])).toEqual(['alacak kalemi (takip talebi: Yargılama Gideri 77,00 TRY; bugün: Vekalet Ücreti 77,00 TRY)']);
      expect(fark([asil, kalem('MASRAF', 30), kalem('ATTORNEY_FEE', 47)], [asil, kalem('MASRAF', 47), kalem('ATTORNEY_FEE', 30)])).toEqual(['alacak kalemi (takip talebi: Masraf 30,00 TRY ve Vekalet Ücreti 47,00 TRY; bugün: Masraf 47,00 TRY ve Vekalet Ücreti 30,00 TRY)']);
    });

    it('belgede kalemin yanında yazan gün değişirse yazılır: vade ve işlemiş faizin dönemi', () => {
      expect(fark([kalem('PRINCIPAL', 100, { dueDate: '2026-05-01T00:00:00.000Z' })], [kalem('PRINCIPAL', 100, { dueDate: new Date('2026-06-01') })])).toEqual(['alacak kalemi (takip talebi: Asıl Alacak (01.05.2026) 100,00 TRY; bugün: Asıl Alacak (01.06.2026) 100,00 TRY)']);
      const faiz = (bas: string, son: string | null) => kalem('INTEREST', 50, { interestStartDate: bas, interestEndDate: son });
      expect(fark([faiz('2026-01-01', null)], [faiz('2026-03-01', null)])).toEqual(['alacak kalemi (takip talebi: İşlemiş Faiz (01.01.2026 - 15.08.2026) 50,00 TRY; bugün: İşlemiş Faiz (01.03.2026 - 15.08.2026) 50,00 TRY)']);
      expect(fark([faiz('2026-01-01', null)], [faiz('2026-01-01', '2026-08-15')])).toEqual([]);
    });

    it('listesi olmayan kayıt, iptal edilen ve sanal kalem, aynı kalemin başka yazılışı fark değildir; tutar farkı iki kez yazılmaz', () => {
      const asil = kalem('PRINCIPAL', '100.00');
      for (const once of [undefined, null, {}, [], [{ demandedAmount: 5 }]]) expect(fark(once, [asil])).toEqual([]);
      expect(fark([asil], [kalem('ASIL_ALACAK', 100), kalem('MASRAF', 9, { status: 'CANCELLED' }), kalem('MASRAF', 9, { isVirtual: true })])).toEqual([]);
      expect(fark([asil], [kalem('PRINCIPAL', 200)], [hesap(), hesap({ asilAlacak: 877.43 })])).toEqual([expect.stringContaining('asıl alacak')]);
    });
  });

  describe('hesabın okumadığı istek bilgisi: takip yolu, dayanak belge, çek tazminatı', () => {
    const ilam = { name: 'Sentetik 1. Mahkeme', caseNumber: '2025/101', decisionNumber: '2026/202', decisionDate: '2026-01-20', summary: 'özet' };
    const senet = (...lines: string[]) => ({ ...ilam, decisionNumber: '', basis: { kind: 'NOTER_SENEDI', label: 'Noter senedi', lines } });
    const taban = { kind: 'ILAMLI', executionPath: 'HACIZ', cambioBankruptcy: false, total: { amount: 100, currency: 'TRY' } } as const;
    const fark = (once: object, simdi: object) => filingBasisChanges(filingBasisOf({ ...taban, ...once }), filingBasisOf({ ...taban, ...simdi }));

    it('yol, ilam ve tazminatın istendiği borçlu değişirse yazılır', () => {
      expect(fark({ kind: 'ILAMSIZ' }, {})).toEqual(['takip yolu (takip talebi: ilamsız takip, HACİZ; bugün: ilamlı takip, HACİZ)']);
      expect(fark({ courtInfo: ilam }, { courtInfo: { ...ilam, caseNumber: '2024/9' } })).toEqual([expect.stringMatching(/^dayanak belge .*2025\/101 E\..*bugün: .*2024\/9 E\./)]);
      expect(fark({ penalty: { drawerOnly: false } }, { penalty: { drawerOnly: true } })).toEqual([expect.stringContaining('yalnız keşideci ile onun avalisti')]);
    });

    it('yazım biçimi, ilam özeti ve çek ile senet ayrımı fark değildir; bir tarafta bilinmeyen bilgi fark üretmez', () => {
      expect(fark({ courtInfo: ilam }, { courtInfo: { ...ilam, name: 'SENTETİK 1.  MAHKEME', caseNumber: '2025/101 E.', summary: 'başka' } })).toEqual([]);
      expect(fark({ kind: 'KAMBIYO_CEK' }, { kind: 'KAMBIYO_SENET' })).toEqual([]);
      expect(fark({}, { courtInfo: ilam, penalty: { drawerOnly: true } })).toEqual([]);
      expect(filingBasisChanges(undefined, filingBasisOf({ ...taban, courtInfo: ilam }))).toEqual([]);
    });

    it('belgedeki taraf adı ve şerh kayda düz yazılmaz; değişirse eski metin gösterilmeden söylenir', () => {
      const once = filingBasisOf({ ...taban, courtInfo: senet('Yevmiye: 77', 'Taraf: Sentetik Kişi') });
      expect(JSON.stringify(once)).not.toContain('Sentetik Kişi');
      expect(filingBasisChanges(once, filingBasisOf({ ...taban, courtInfo: senet('Yevmiye: 78', 'Taraf: Sentetik Kişi') }))).toEqual(['dayanak belgenin yevmiye, taraf ya da şerh bilgisi (takip talebinden sonra değişti)']);
    });
  });
});
