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

  // Taraf listesi kapanış bloğunun dışındadır: içindeyken bir sayfayı aşan blok PDF'ten imzasıyla birlikte düşüyordu
  it.each((['getIhbarname89_1Template', 'getIhbarname89_2Template', 'getIhbarname89_3Template'] as const).flatMap((ad) => [3, 60].map((sayi) => [ad, sayi] as const)))('%s: %i alacaklı ve aynı sayıda vekilde bütün taraflar yazılır, hesap ve imza ayrılmaz', async (ad, sayi) => {
    const taraflar = (on: string) => Array.from({ length: sayi }, (_, i) => ({ name: `${on} ${i + 1}`, address: ADRES }));
    const kalabalik = { ...data, creditors: taraflar('Sentetik Alacaklı'), lawyers: taraflar('Av. Sentetik Vekil'), debtorLawyer: { name: 'Av. Sentetik Karşı Vekil', address: ADRES } };
    const { pages } = extractPdfText(await (servis as unknown as { generatePdf(d: unknown): Promise<Buffer> }).generatePdf(belgeler[ad](kalabalik, ucuncu)));
    const sayfalar = pages.map((metin) => metin.replace(/\s+/g, ''));
    const eksik = [...kalabalik.creditors, ...kalabalik.lawyers, kalabalik.debtorLawyer].filter(({ name }) => !sayfalar.join('').includes(`${name},Adres:`.replace(/\s+/g, '')));
    expect(eksik).toEqual([]);
    const son = sayfalar[sayfalar.length - 1];
    expect([son.includes('İCRADAİRESİHESAPBİLGİLERİ'), son.includes('IBAN:'), son.includes('İmza-Mühür')]).toEqual([true, true, true]);
  });

  it('alacak haczi talebinde bölüm başlığı sayfanın sonunda tablosundan ayrı kalmaz', async () => {
    const dis = { externalOffice: 'Sentetik 9. İcra Müdürlüğü', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Karşı Taraf', claimAmount: 777.43 };
    const ayri: number[] = [];
    for (let n = 20; n <= 90; n += 1) {
      const kalabalik = { ...data, creditor: { name: Array.from({ length: n }, (_, i) => `Sentetik Alacaklı ${i + 1} Sanayi ve Ticaret Anonim Şirketi`).join(', ') } };
      const { pages } = extractPdfText(await (servis as unknown as { generatePdf(d: unknown): Promise<Buffer> }).generatePdf(belgeler.getAlacakHacziTalebiTemplate(kalabalik, dis)));
      if (pages.some((metin) => /(HACİZKONULACAKDOSYABİLGİLERİ|BİZİMDOSYABİLGİLERİ|PARANINGÖNDERİLECEĞİHESAP):$/.test(metin.replace(/\s+/g, '')))) ayri.push(n);
      const tam = pages.join('').replace(/\s+/g, '');
      expect([tam.split('HACİZKONULACAKDOSYABİLGİLERİ:').length, tam.includes(`SentetikAlacaklı${n}Sanayi`), tam.includes('saygılarımlaarzederim')]).toEqual([2, true, true]);
    }
    expect(ayri).toEqual([]);
  }, 120_000);
});
