import { DocumentService } from '../document.service';
import { TemplateService, type DocumentData } from '../template.service';

/** 89 ihbarnamelerinde imza bölümü sayfanın dışına düşmez ve ikiye bölünmez (89/1 ve 89/2 iki sayfaya taşıyordu). Değerler sentetiktir. */
describe('89 ihbarnameleri tek sayfaya sığar', () => {
  const belgeler = new TemplateService();
  const servis = new DocumentService({} as never, belgeler, { log: jest.fn() } as never);
  const data = {
    fileNumber: '2026/77743', executionOffice: 'SENTETİK İCRA DAİRESİ', executionOfficeDetails: { name: 'Sentetik', bankName: 'Sentetik Banka', branchName: 'Merkez', iban: 'TR00 0000 0000 0000 0000 0000 00' },
    creditor: { name: 'Sentetik Alacaklı Sanayi ve Ticaret Anonim Şirketi' }, debtor: { name: 'Sentetik Borçlu Sanayi ve Ticaret Limited Şirketi', identityNo: '0000000000' },
    amounts: { principal: 777.43, total: 777.43, currency: 'TRY' }, dates: { created: new Date() },
  } as DocumentData;
  const ucuncu = { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik Mahalle, Sentetik Sokak No: 3, Ankara', firstIhbarnameDate: '01.02.2026', secondIhbarnameDate: '01.03.2026' } as never;

  it.each(['getIhbarname89_1Template', 'getIhbarname89_2Template', 'getIhbarname89_3Template'] as const)('%s', async (ad) => {
    const pdf: Buffer = await (servis as unknown as { generatePdf(d: unknown): Promise<Buffer> }).generatePdf(belgeler[ad](data, ucuncu));
    expect(pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
  });
});
