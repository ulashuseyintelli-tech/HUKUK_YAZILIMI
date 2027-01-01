import { DocumentService } from '../document.service';
import { extractPdfText } from '../../template-engine/__tests__/pdf-text-extract';
import { TemplateService, type DocumentData } from '../template.service';

/** 89 ihbarnamelerinde imza bölümü sayfanın dışına düşmez ve ikiye bölünmez (89/1 ve 89/2 iki sayfaya taşıyordu); taraf adresleriyle de (Yönetmelik m. 42/2). Değerler sentetiktir. */
describe('89 ihbarnameleri tek sayfaya sığar', () => {
  const ADRES = 'Sentetik Mahalle, Sentetik Uzun Cadde, Sentetik Sokak No: 3 Kat: 4 Daire: 5 / Çankaya / Ankara';
  const belgeler = new TemplateService();
  const servis = new DocumentService({} as never, belgeler, { log: jest.fn() } as never);
  const data = {
    fileNumber: '2026/77743', executionOffice: 'SENTETİK İCRA DAİRESİ', executionOfficeDetails: { name: 'Sentetik', bankName: 'Sentetik Banka', branchName: 'Merkez', iban: 'TR00 0000 0000 0000 0000 0000 00' },
    creditor: { name: 'Sentetik Alacaklı Sanayi ve Ticaret Anonim Şirketi', address: ADRES }, debtor: { name: 'Sentetik Borçlu Sanayi ve Ticaret Limited Şirketi', identityNo: '0000000000', address: ADRES },
    lawyers: [{ name: 'Av. Sentetik Birinci Vekil', address: ADRES }],
    amounts: { principal: 777.43, total: 777.43, currency: 'TRY', scope: 'faiz, giderler ve diğer alacaklar dahil' }, dates: { created: new Date() },
  } as DocumentData;
  const ucuncu = { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik Mahalle, Sentetik Sokak No: 3, Ankara', firstServedOn: '03.02.2026', secondServedOn: '03.03.2026' } as never;

  it.each(['getIhbarname89_1Template', 'getIhbarname89_2Template', 'getIhbarname89_3Template'] as const)('%s', async (ad) => {
    const pdf: Buffer = await (servis as unknown as { generatePdf(d: unknown): Promise<Buffer> }).generatePdf(belgeler[ad](data, ucuncu));
    expect(pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
  });

  it.each(['getIhbarname89_1Template', 'getIhbarname89_2Template', 'getIhbarname89_3Template'] as const)('%s: çok taraflı dosya ikinci sayfaya geçse de kapanış bölünmez', async (ad) => {
    const taraf = (name: string) => ({ name, address: ADRES });
    const kalabalik = { ...data, creditors: [1, 2, 3].map((n) => taraf(`Sentetik Alacaklı ${n}`)), lawyers: [1, 2, 3].map((n) => taraf(`Av. Sentetik Vekil ${n}`)), debtorLawyer: taraf('Av. Sentetik Karşı Vekil') };
    const { pages } = extractPdfText(await (servis as unknown as { generatePdf(d: unknown): Promise<Buffer> }).generatePdf(belgeler[ad](kalabalik, ucuncu)));
    const sayfa = (soz: string) => pages.findIndex((metin) => metin.replace(/\s+/g, '').includes(soz));
    expect(sayfa('İmza-Mühür')).toBeGreaterThanOrEqual(0);
    expect([sayfa('TARAFBİLGİLERİ'), sayfa('Av.SentetikKarşıVekil'), sayfa('IBAN:')]).toEqual(Array(3).fill(sayfa('İmza-Mühür')));
  });
});
