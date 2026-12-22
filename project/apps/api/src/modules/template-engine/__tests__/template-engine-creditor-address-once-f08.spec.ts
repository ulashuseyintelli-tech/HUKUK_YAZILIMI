/**
 * F08 R03 PR-8 (§3.18) — takip talebi çıktılarında alacaklı il / ilçesi BİR KEZ (saf; DB / ağ yok).
 *
 * Kusur: dosya yolunda `creditors[].address` kanonik çözümleyicinin satırıdır ve ilçe / ili zaten
 * taşır ("Sokak, İlçe/İl"); PDF ve Word üreticileri ilçe ve ili ayrıca ekliyor, çıktıda ikişer kez
 * görünüyordu. Bu testler ÜRETİLEN PDF'in ve DOCX'in içindeki metni okur (üretici taklit edilmez).
 *
 * Veri sentetiktir; il / ilçe adları belgenin başka yerinde geçmeyecek biçimde seçilmiştir.
 * Çözümleyici sırası (`resolveClientAddress`) ve eski düz alan yedeği bu testin konusu değildir
 * (bkz. client-address-resolver.spec.ts, template-engine-creditor-address.spec.ts).
 */
import * as AdmZip from 'adm-zip';
import { resolveClientAddress } from '../../client/client-address-resolver';
import { formatCreditorAddressLine, TemplateEngineService, type TemplateData } from '../template-engine.service';
import { extractPdfText } from './pdf-text-extract';

const DISTRICT = 'Mavikent';
const CITY = 'Yeşilova';
/** Kanonik çözümleyicinin ürettiği biçim: "sokak, ilçe/il". */
const CANONICAL_LINE = `Sentetik Mah. Deneme Sok. No:1, ${DISTRICT}/${CITY}`;
const STREET_ONLY = 'Sentetik Mah. Deneme Sok. No:1';

function data(creditor: { address: string; district?: string; city?: string }, overrides: Partial<TemplateData> = {}): TemplateData {
  return {
    fileNumber: 'F08-P8/1',
    filingDate: '2026-12-22',
    executionOffice: { name: 'Sentetik İcra Dairesi', city: 'Örnekşehir' },
    creditors: [{ type: 'INDIVIDUAL', name: 'Sentetik Alacaklı', identityNo: '10000000146', ...creditor }],
    lawyers: [{ name: 'Av. Sentetik Vekil', barNumber: '1', barCity: 'Örnekşehir', address: 'Vekil Sok. No:2 Örnekşehir' }],
    debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu', identityNo: '10000000146', role: 'ASIL_BORCLU', address: 'Borçlu Sok. No:3', district: 'Borçluilçe', city: 'Borçluil' }],
    claimItems: [{ type: 'PRINCIPAL', description: 'Asıl Alacak', amount: 1000, currency: 'TRY', dueDate: '2026-06-01', interestType: 'YASAL' }],
    totals: { principal: 1000, interest: 0, fees: 0, total: 1000, currency: 'TRY' },
    interestInfo: { type: 'YASAL', rate: 24, description: 'Yasal faiz' },
    caseType: 'GENEL_ICRA',
    subCategory: 'ILAMSIZ',
    executionPath: 'HACIZ',
    ...overrides,
  } as TemplateData;
}

function buildService(caseData: TemplateData) {
  const audit: any = { logAction: jest.fn(), log: jest.fn() };
  const service = new TemplateEngineService({} as any, { getInterestRate: jest.fn().mockReturnValue(24) } as any, audit);
  jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  jest.spyOn(service as any, 'getCaseData').mockResolvedValue(caseData);
  return service;
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** DOCX gövdesindeki görünür metin: yalnız `w:t` metin düğümleri okunur (etiket silme yapılmaz). */
function docxText(docx: Buffer): string {
  const entry = new AdmZip(docx).getEntry('word/document.xml');
  if (!entry) throw new Error('DOCX gövdesi bulunamadı');
  const xml = entry.getData().toString('utf8');
  return Array.from(xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), (match) => match[1]).join('');
}

afterEach(() => jest.restoreAllMocks());

describe('F08 PR-8 — formatCreditorAddressLine (saf kural)', () => {
  it('ilçe / il değerinin KENDİSİ ayırıcı içeriyorsa (tek alana "ilçe / il" yazılmış) yeniden eklenmez', () => {
    const district = `${DISTRICT} / ${CITY}`;
    const line = `${STREET_ONLY}, ${district}`;
    expect(formatCreditorAddressLine({ address: line, district, city: undefined })).toBe(line);
    // Parçalardan biri satırda yoksa ekleme sürer (kayıp olmaz).
    expect(formatCreditorAddressLine({ address: `${STREET_ONLY}, ${DISTRICT}`, district, city: undefined })).toBe(
      `${STREET_ONLY}, ${DISTRICT} / ${district}`,
    );
  });

  it('GERÇEK çözümleyici zinciri: yapısal adres (bölge + posta kodu dahil) → il ve ilçe birer kez', () => {
    const resolved = resolveClientAddress({
      addresses: [{ isPrimary: true, street: STREET_ONLY, district: DISTRICT, city: CITY, region: 'Sentetik Bölge', postalCode: '00000' }],
    } as any);
    const out = formatCreditorAddressLine({ address: resolved.line, district: resolved.district, city: resolved.city });
    expect(out).toBe(resolved.line);
    expect(count(out, DISTRICT)).toBe(1);
    expect(count(out, CITY)).toBe(1);
    expect(out).toContain('Sentetik Bölge');
    expect(out).toContain('00000');
  });

  it('GERÇEK çözümleyici zinciri: eski düz alan yedeği → il ve ilçe birer kez', () => {
    const resolved = resolveClientAddress({ addresses: [], address: STREET_ONLY, district: DISTRICT, city: CITY } as any);
    const out = formatCreditorAddressLine({ address: resolved.line, district: resolved.district, city: resolved.city });
    expect(count(out, DISTRICT)).toBe(1);
    expect(count(out, CITY)).toBe(1);
  });

  it('kanonik satır ilçe / ili taşıyorsa ikisi de yeniden eklenmez', () => {
    expect(formatCreditorAddressLine({ address: CANONICAL_LINE, district: DISTRICT, city: CITY })).toBe(CANONICAL_LINE);
  });

  it('yalnız sokak verilmişse (taslak yolu) ilçe ve il eklenmeye devam eder', () => {
    expect(formatCreditorAddressLine({ address: STREET_ONLY, district: DISTRICT, city: CITY })).toBe(`${STREET_ONLY} / ${DISTRICT} / ${CITY}`);
  });

  it('satır yalnız ili taşıyorsa ilçe eklenir, il eklenmez', () => {
    expect(formatCreditorAddressLine({ address: `${STREET_ONLY}, ${CITY}`, district: DISTRICT, city: CITY })).toBe(`${STREET_ONLY}, ${CITY} / ${DISTRICT}`);
  });

  it('karşılaştırma tr-TR harf duyarsızdır (İ / ı)', () => {
    expect(formatCreditorAddressLine({ address: 'Deneme Sok., ILGIN/İZMİR', district: 'Ilgın', city: 'izmir' })).toBe('Deneme Sok., ILGIN/İZMİR');
  });

  it('alt dize eşleşmesi SAYILMAZ: sokak adındaki il adı ilin yazılmasını engellemez', () => {
    expect(formatCreditorAddressLine({ address: `${CITY} Caddesi No:4`, district: DISTRICT, city: CITY })).toBe(`${CITY} Caddesi No:4 / ${DISTRICT} / ${CITY}`);
  });

  it('boş parçalar atlanır; satırda geçmeyen ilçe = il eski biçimiyle iki kez yazılmaya devam eder (kapsam dışı)', () => {
    expect(formatCreditorAddressLine({ address: STREET_ONLY, district: CITY, city: CITY })).toBe(`${STREET_ONLY} / ${CITY} / ${CITY}`);
    expect(formatCreditorAddressLine({ address: STREET_ONLY, district: ' ', city: null })).toBe(STREET_ONLY);
  });
});

describe('F08 PR-8 — üretilen takip talebi çıktısı', () => {
  it('PDF (dosya yolu): il ve ilçe birer kez; sokak korunur', async () => {
    const pdf = await buildService(data({ address: CANONICAL_LINE, district: DISTRICT, city: CITY })).generatePdfFromCase('case-1', 'takip-talebi', 't1');
    const text = extractPdfText(pdf).text;
    expect(count(text, DISTRICT)).toBe(1);
    expect(count(text, CITY)).toBe(1);
    expect(text).toContain('SentetikMah.DenemeSok.No:1');
  });

  it('Word (dosya yolu): il ve ilçe birer kez; sokak korunur', async () => {
    const docx = await buildService(data({ address: CANONICAL_LINE, district: DISTRICT, city: CITY })).generateWordFromCase('case-1', 'takip-talebi', 't1');
    const text = docxText(docx);
    expect(count(text, DISTRICT)).toBe(1);
    expect(count(text, CITY)).toBe(1);
    expect(text).toContain(STREET_ONLY);
  });

  it('PDF ve Word (taslak yolu, yalnız sokak): il ve ilçe yine birer kez YAZILIR (kaybolmaz)', async () => {
    const draft = data({ address: STREET_ONLY, district: DISTRICT, city: CITY }, { isDraft: true } as Partial<TemplateData>);
    const service = buildService(draft);
    const pdfText = extractPdfText(await service.generateTakipTalebiPdf(draft)).text;
    const wordText = docxText(await service.generateTakipTalebiWord(draft));
    for (const text of [pdfText, wordText]) {
      expect(count(text, DISTRICT)).toBe(1);
      expect(count(text, CITY)).toBe(1);
    }
  });
});
