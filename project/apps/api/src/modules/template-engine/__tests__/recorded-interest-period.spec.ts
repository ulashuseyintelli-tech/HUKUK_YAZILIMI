import * as AdmZip from 'adm-zip';
import { exportedClaims } from '../../uyap-export/uyap-export-claim-rows';
import { filingClaimsOf } from '../filing-claims';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { extractPdfText, stripWhitespace } from './pdf-text-extract';
import { sentetikOran } from './sentetik-oran';

/**
 * Kayıtlı işlemiş faizin dönemi (F-1, F-2): takip talebi ve ödeme emrinin her biçimi aynı dönemi yazar; kalemin vadesi faiz günü
 * sanılmaz; günü olmayan ya da çelişkili kayıtta dönem uydurulmaz. Veri sentetiktir (191 senaryo ölçümü, olağan dosya 07).
 */
const gun = (iso?: string) => (iso ? new Date(`${iso}T00:00:00.000Z`) : null);
type Faiz = { itemType?: string; description?: string; start?: string; end?: string; due?: string };
const dosya = (faiz: Faiz) => ({
  id: 'case-1', caseDate: gun('2026-12-15'), currency: 'TRY', dues: [],
  claimItems: [
    { id: 'k1', itemType: 'PRINCIPAL', status: 'ACTIVE', demandedAmount: 10_000, amount: 10_000, currency: 'TRY', description: 'Asıl Alacak', dueDate: gun('2026-10-01'), metadata: null },
    { id: 'k2', itemType: faiz.itemType ?? 'INTEREST', status: 'ACTIVE', demandedAmount: 250.25, amount: 250.25, currency: 'TRY', description: faiz.description ?? 'İşlemiş Faiz', dueDate: gun(faiz.due), interestStartDate: gun(faiz.start), interestEndDate: gun(faiz.end), metadata: null },
  ],
});

/** Dosyanın belgeleri; anahtar belge ve biçim, değer boşluksuz metin. */
async function belgeler(faiz: Faiz): Promise<Record<string, string>> {
  const { filingDate, claimItems, totals } = filingClaimsOf(dosya(faiz));
  const data = {
    fileNumber: 'DONEM/1', filingDate, executionOffice: { name: 'Sentetik Daire', city: 'İzmir' }, creditors: [], lawyers: [], debtors: [], claimItems, totals,
    interestInfo: { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true, accrual: 'ACCRUES' },
    caseType: 'GENEL_ICRA', subCategory: 'ILAMSIZ', executionPath: 'HACIZ',
  } as unknown as TemplateData;
  const service = new TemplateEngineService({} as never, sentetikOran(), { logAction: jest.fn(), log: jest.fn() } as never);
  jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  jest.spyOn(service as any, 'getCaseData').mockResolvedValue(data);
  const word = async (tur: string) => Array.from(new AdmZip(await service.generateWordFromCase('case-1', tur as never, 't')).readAsText('word/document.xml').matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), (m) => m[1]).join('');
  const pdf = async (tur: string) => extractPdfText(await service.generatePdfFromCase('case-1', tur as never, 't')).text;
  const sonuc: Record<string, string> = {
    'talep metin': (await service.generateTakipTalebiFromCase('case-1', 't')).content,
    'talep word': await word('takip-talebi'), 'talep pdf': await pdf('takip-talebi'),
    'emir metin': (await service.generateOdemeEmriFromCase('case-1', 't')).content, 'emir word': await word('odeme-emri'), 'emir pdf': await pdf('odeme-emri'),
    'talep xml': (service as any).createXmlDocument(data, 'takip-talebi', 'TT'), 'talep udf': JSON.stringify((service as any).createUdfDocument(data, 'takip-talebi', 'TT')),
    'uyap satırı': exportedClaims(dosya(faiz) as never).map((row) => row.description).join(' '),
  };
  return Object.fromEntries(Object.entries(sonuc).map(([ad, metin]) => [ad, stripWhitespace(metin)]));
}
const eksikler = (b: Record<string, string>, metin: string) => Object.entries(b).filter(([, v]) => !v.includes(stripWhitespace(metin))).map(([ad]) => ad);
const gecenler = (b: Record<string, string>, metin: RegExp) => Object.entries(b).filter(([, v]) => metin.test(v)).map(([ad]) => ad);

afterEach(() => jest.restoreAllMocks());

describe('kayıtlı işlemiş faizin dönemi belgelerde', () => {
  it('başlangıcı yazılı kalemde her biçim o günü yazar, kalemin vadesini yazmaz (olağan dosya 07)', async () => {
    const b = await belgeler({ start: '2026-11-15', due: '2026-12-14' });
    expect(eksikler(b, 'İşlemiş Faiz (başlangıç: 15.11.2026)')).toEqual([]);
    expect(gecenler(b, /14\.12\.2026|2026-12-14/)).toEqual([]);
  });

  it('"Takip Öncesi Faiz" kaleminin başlangıcı ve bitişi her biçimde yazılıdır', async () => {
    const b = await belgeler({ itemType: 'PRE_INTEREST', description: 'Takip Öncesi Faiz', start: '2026-10-01', end: '2026-12-15', due: '2026-12-14' });
    expect(eksikler(b, 'Takip Öncesi Faiz (01.10.2026 - 15.12.2026)')).toEqual([]);
    expect(gecenler(b, /14\.12\.2026|2026-12-14/)).toEqual([]);
  });

  it.each<[string, Faiz]>([
    ['gün yok', { due: '2026-12-14' }],
    ['yalnız bitiş', { end: '2026-12-14' }],
    ['bitiş başlangıçtan önce', { start: '2026-11-15', end: '2026-11-14' }],
    ['başlangıç takip gününde', { start: '2026-12-15' }],
    ['bitiş takipten sonra', { start: '2026-11-15', end: '2026-12-16' }],
  ])('%s: dönem yazılmaz, yerine başka gün konmaz', async (_ad, faiz) => {
    const b = await belgeler(faiz);
    expect(eksikler(b, 'İşlemiş Faiz')).toEqual([]);
    expect(gecenler(b, /İşlemişFaiz\(|1[456]\.1[12]\.2026\)|<DueDate>2026-12/)).toEqual([]);
  });

  it('açıklaması dönemi zaten söyleyen kalemde dönem ikinci kez yazılmaz', async () => {
    const b = await belgeler({ description: '15.11.2026 - 15.12.2026 arası işlemiş faiz', start: '2026-11-15', end: '2026-12-15' });
    expect(eksikler(b, '15.11.2026 - 15.12.2026 arası işlemiş faiz')).toEqual([]);
    expect(gecenler(b, /faiz\(15\.11/)).toEqual([]);
  });

  it('asıl alacağın vadesi yazılmaya devam eder', async () => {
    const b = await belgeler({ start: '2026-11-15' });
    expect([b['talep word'], b['talep pdf']].every((metin) => metin.includes('AsılAlacak(01.10.2026)'))).toBe(true);
  });

  it('kaydedilmemiş taslak: gönderilen dönem aynı biçimde yazılır, faiz satırının vadesi yazılmaz', () => {
    const service = new TemplateEngineService({} as never, sentetikOran(), {} as never) as any;
    const satir = (ek: object) => service.normalizeClientDraft({
      filingDate: '2026-12-15', caseType: 'GENEL_ICRA', subCategory: 'ILAMSIZ', totals: { principal: 0, interest: 5, fees: 0, total: 5, currency: 'TRY' },
      claimItems: [{ type: 'INTEREST', description: 'İşlemiş Faiz (YASAL)', amount: 5, currency: 'TRY', dueDate: '2026-12-14', ...ek }],
    }).claimItems[0];
    expect(satir({ interestStartDate: '2026-11-15', interestEndDate: '2026-12-15' })).toMatchObject({ description: 'İşlemiş Faiz (YASAL) (15.11.2026 - 15.12.2026)', dueDate: undefined });
    expect(satir({})).toMatchObject({ description: 'İşlemiş Faiz (YASAL)', dueDate: undefined });
  });
});
