/** D04-Y05/Y06/Y07: çek şikâyetinde çek seçimi, ibraz süresi ve şirket çekinde sanık yeri; kayıtlı şablonda taraf bölümlerinin yinelenmesi (Y01). Saf. */
import { companyDrawerComplaint, complaintCheckProblems, pickComplaintCheck } from '../check-complaint-gate';
import { repeatPartyBlocks } from '../../document/document-parties';

const cek = (o: object = {}) => ({ id: 'c1', type: 'CEK', bankName: 'Sentetik Bank', issueDate: '2026-01-05', presentationDate: '2026-01-06', isBounced: true, bounceDate: '2026-01-06', ...o });

describe('çek şikâyeti kapıları', () => {
  it('birden çok karşılıksız çekte sorulur; dosyada olmayan çek seçilemez', () => {
    const iki = [cek({ isBounced: false }), cek({ id: 'c2' })];
    expect(pickComplaintCheck(iki)?.id).toBe('c2');
    expect(pickComplaintCheck([cek(), cek({ id: 'c2' })], 'c2')?.id).toBe('c2');
    expect(() => pickComplaintCheck([cek(), cek({ id: 'c2' })])).toThrow(/2 çek var/);
    expect(() => pickComplaintCheck(iki, 'baska')).toThrow(/bu dosyada kayıtlı değil/);
    expect(pickComplaintCheck([])).toBeUndefined();
  });

  it.each([
    ['onuncu gün', '2026-01-15', 0, null], ['on birinci gün', '2026-01-16', 0, 'on günden sonra'], ['bir ay dolunca', '2026-02-05', 0, 'on günden sonra'], ['bir aydan sonra', '2026-02-06', 0, 'bir aydan sonra'],
    ['üç ayın son günü pazar: izleyen iş günü', '2026-04-06', 0, 'bir aydan sonra'], ['üç aydan sonra', '2026-04-07', 1, null], ['düzenleme gününden önce', '2026-01-04', 1, null],
  ])('ibraz %s (%s)', (_ad, presentationDate, eksik, uyari) => {
    const { missing, warnings } = complaintCheckProblems(cek({ presentationDate, bounceDate: presentationDate }));
    expect([missing.length, warnings.length]).toEqual([eksik, uyari ? 1 : 0]);
    if (uyari) expect(warnings[0]).toContain(uyari);
  });

  it('ay sonunda düzenlenen çekte süre kısa ayın son gününe kadardır', () => {
    const { warnings } = complaintCheckProblems(cek({ issueDate: '2026-01-31', presentationDate: '2026-03-03', bounceDate: '2026-03-03' })); // 28.02.2026 cumartesi -> 02.03
    expect(warnings[0]).toContain('bir aydan sonra');
  });

  it('sanık yeri bulunamayan metin basılmaz', () => {
    expect(() => companyDrawerComplaint('SANIK : başka metin')).toThrow(/sanığın yazılacağı yer/);
  });
});

describe('kayıtlı şablonda taraf bölümü', () => {
  it('bölüm her taraf için yinelenir; tek tarafta metin değişmez', () => {
    const metin = "BORÇLU: {{debtor.name}}\n{{debtor.identityNo ? 'No: ' + debtor.identityNo : ''}}\nAdres: {{debtor.address}}\n\nTALEP {{debtor.name}}";
    expect(repeatPartyBlocks(metin, 'debtor', 1)).toBe(metin);
    expect(repeatPartyBlocks(metin, 'debtor', 2)).toBe("BORÇLU: {{debtor1.name}}\n{{debtor1.identityNo ? 'No: ' + debtor1.identityNo : ''}}\nAdres: {{debtor1.address}}\nBORÇLU: {{debtor2.name}}\n{{debtor2.identityNo ? 'No: ' + debtor2.identityNo : ''}}\nAdres: {{debtor2.address}}\n\nTALEP {{debtor.name}}");
    expect(repeatPartyBlocks('Alacaklı: {{creditor.name}} {{creditor.identityNo}}', 'creditor', 2)).toBe('Alacaklı: {{creditor1.name}} {{creditor1.identityNo}}\nAlacaklı: {{creditor2.name}} {{creditor2.identityNo}}');
  });

  it('bölüm dışında istenen kimlik ya da adres çok taraflı dosyada yazılamaz', () => {
    expect(repeatPartyBlocks('Borçlunun adresi {{debtor.address}} yazılıdır', 'debtor', 2)).toBeNull();
  });
});
