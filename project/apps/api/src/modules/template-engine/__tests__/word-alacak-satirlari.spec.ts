import * as AdmZip from 'adm-zip';
import { computeTemplateTotals } from '../template-case-classification';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { extractPdfText, stripWhitespace } from './pdf-text-extract';
import { sentetikOran } from './sentetik-oran';

/**
 * Word takip talebinde alacak satırları: her alacak bir kez yazılır, satırların toplamı belgenin toplamına eşittir ve senedin
 * düzenleme tarihi PDF'teki gibi yazar. Veri sentetiktir (191 senaryo ölçümü, TAKIP_ONCESI-05 ve KAMBIYO-01).
 */
const item = (type: string, description: string, amount: number) => ({ type, description, amount, currency: 'TRY' });

function data(claimItems: ReturnType<typeof item>[], overrides: Partial<TemplateData> = {}): TemplateData {
  return {
    fileNumber: 'WORD/1', filingDate: '2026-12-15', executionOffice: { name: '', city: '' }, creditors: [], lawyers: [], debtors: [],
    claimItems, totals: computeTemplateTotals(claimItems, 'TRY'),
    interestInfo: { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true },
    caseType: 'GENEL_ICRA', subCategory: 'ILAMSIZ', executionPath: 'HACIZ', ...overrides,
  } as TemplateData;
}

/** Üretilen belgenin 4. maddesi ile 8. maddesi. */
async function madde(caseData: TemplateData, format: 'word' | 'pdf'): Promise<{ dort: string; sekiz: string }> {
  const service = new TemplateEngineService({} as never, sentetikOran(), { logAction: jest.fn(), log: jest.fn() } as never);
  jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  jest.spyOn(service as any, 'getCaseData').mockResolvedValue(caseData);
  let text: string;
  if (format === 'word') {
    const xml = new AdmZip(await service.generateWordFromCase('case-1', 'takip-talebi', 'tenant-1')).readAsText('word/document.xml');
    text = Array.from(xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), (match) => match[1]).join('\n');
  } else text = extractPdfText(await service.generatePdfFromCase('case-1', 'takip-talebi', 'tenant-1')).text;
  const flat = stripWhitespace(text);
  const between = (from: string, to: string) => flat.slice(flat.indexOf(from), flat.indexOf(to));
  return { dort: between('4-Alacağın', '5-Taşınır'), sekiz: between('8-Tevdi', '9-Alacaklının') };
}

/** Toplam çizgisinden önceki satırların tutarları (kuruş). */
const satirToplami = (dort: string) =>
  Array.from(dort.split('+-')[0].matchAll(/(\d{1,3}(?:\.\d{3})*),(\d{2})TL/g), (m) => Number(m[1].replace(/\./g, '')) * 100 + Number(m[2])).reduce((a, b) => a + b, 0);

afterEach(() => jest.restoreAllMocks());

describe('Word takip talebi alacak satırları', () => {
  it.each([
    ['ayrı yazılmış takip öncesi faizler', [item('PRINCIPAL', 'Asıl Alacak', 100_000), item('PRE_INTEREST', 'Takip Öncesi Faiz', 4183), item('PRE_INTEREST', 'Takip Öncesi Faiz', 3778)]],
    ['yalnız nafaka kalemi', [item('NAFAKA', 'Nafaka', 7000.43)]],
    ['yalnız kira kalemi ve masraf', [item('KIRA_ALACAGI', 'Kira Alacağı', 24_000), item('EXPENSE', 'Masraf', 777.43)]],
    ['asıl alacak ve kira', [item('PRINCIPAL', 'Asıl Alacak', 10_000), item('KIRA', 'Kira Alacağı', 5000)]],
    ['işlemiş faiz ve takip öncesi faiz', [item('PRINCIPAL', 'Asıl Alacak', 10_000), item('INTEREST', 'İşlemiş Faiz', 250.25), item('PRE_INTEREST', 'Takip Öncesi Faiz', 111.11)]],
  ])('%s: satırların toplamı belgenin toplamıdır, Word ve PDF aynı tutarları yazar', async (_ad, claimItems) => {
    const caseData = data(claimItems);
    const beklenen = Math.round(caseData.totals.total * 100);
    expect(satirToplami((await madde(caseData, 'word')).dort)).toBe(beklenen);
    expect(satirToplami((await madde(caseData, 'pdf')).dort)).toBe(beklenen);
  });

  it('kalem kaydı olmayan taslakta toplam asıl alacak ve faiz satırı yazılmaya devam eder', async () => {
    const caseData = data([], { totals: { principal: 1000, interest: 50, fees: 0, total: 1050, currency: 'TRY' } });
    const { dort } = await madde(caseData, 'word');
    expect(dort).toContain('1.000,00TLAsılAlacak');
    expect(dort).toContain('50,00TLİşlemişFaiz');
  });

  it('senedin düzenleme tarihi Word ve PDF takip talebinde aynıdır (madde 8)', async () => {
    const senet = { type: 'SENET', amount: '1.000,00', currency: 'TRY', issueDate: '2026-06-01', dueDate: '2026-12-01' };
    const caseData = data([item('PRINCIPAL', 'Asıl Alacak', 1000)], { instrumentInfo: senet, instrumentInfos: [senet] } as Partial<TemplateData>);
    const word = (await madde(caseData, 'word')).sekiz;
    expect(word).toContain('DüzenlemeTarihi:01.06.2026');
    expect((await madde(caseData, 'pdf')).sekiz).toContain('DüzenlemeTarihi:01.06.2026');
  });
});
