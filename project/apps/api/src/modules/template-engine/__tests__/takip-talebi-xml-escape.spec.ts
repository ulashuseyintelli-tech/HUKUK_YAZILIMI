/** CodeQL js/reflected-xss (#23): istekten gelen tür, tutar ve oran değerleri XML'e kaçışlanarak yazılır (saf; DB yok). */
import { TemplateEngineService, type TemplateData } from '../template-engine.service';

const INJECT = '"><script xmlns="http://www.w3.org/1999/xhtml">1</script><x y="';
const ESCAPED = '&quot;&gt;&lt;script xmlns=&quot;http://www.w3.org/1999/xhtml&quot;&gt;1&lt;/script&gt;&lt;x y=&quot;';

const data = {
  fileNumber: 'R04/1',
  filingDate: '2026-12-24',
  executionOffice: { name: 'Sentetik İcra Dairesi', city: 'Örnekşehir' },
  creditors: [{ type: 'INDIVIDUAL', name: 'Sentetik Alacaklı', identityNo: '10000000146', address: 'Sentetik Sok. No:1' }],
  lawyers: [{ name: 'Av. Sentetik Vekil', barNumber: '1', barCity: 'Örnekşehir', address: 'Vekil Sok. No:2' }],
  debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu', identityNo: '10000000146', role: 'ASIL_BORCLU', address: 'Borçlu Sok. No:3' }],
  claimItems: [{ type: 'PRINCIPAL', description: 'Asıl Alacak', amount: 1000, currency: 'TRY', dueDate: '2026-06-01', interestType: 'YASAL' }],
  totals: { principal: 1000, interest: 0, fees: 0, total: 1000, currency: 'TRY' },
  interestInfo: { type: 'YASAL', rate: 24, description: 'Yasal faiz' },
  caseType: 'GENEL_ICRA',
  subCategory: 'ILAMSIZ',
  executionPath: 'HACIZ',
} as unknown as TemplateData;

describe('takip talebi XML — istek değerleri belgeye etiket ekleyemez', () => {
  const build = () => {
    const service = new TemplateEngineService({} as never, { getInterestRate: () => 24 } as never, {} as never);
    jest.spyOn((service as unknown as { logger: { log: () => void } }).logger, 'log').mockImplementation(() => undefined);
    return service;
  };

  it.each(['creditors', 'debtors'] as const)('%s türü kaçışlanır', (field) => {
    const xml = build().generateTakipTalebiXml({ ...data, [field]: [{ ...(data[field][0] as object), type: INJECT }] } as unknown as TemplateData);
    expect(xml).not.toContain('<script');
    expect(xml).toContain(`type="${ESCAPED}"`);
  });

  // Sayı beklenen alanlar da istek gövdesinden gelir; çalışma anında metin olabilir.
  it.each([
    ['Amount', { claimItems: [{ ...(data.claimItems[0] as object), amount: INJECT }] }],
    ['Principal', { totals: { ...data.totals, principal: INJECT } }],
    ['Interest', { totals: { ...data.totals, interest: INJECT } }],
    ['Fees', { totals: { ...data.totals, fees: INJECT } }],
    ['Total', { totals: { ...data.totals, total: INJECT } }],
    ['Rate', { interestInfo: { ...data.interestInfo, rate: INJECT } }],
    ['VariableRate', { interestInfo: { ...data.interestInfo, variableRate: INJECT } }],
  ])('%s alanı kaçışlanır', (tag, change) => {
    const xml = build().generateTakipTalebiXml({ ...data, ...change } as unknown as TemplateData);
    expect(xml).not.toContain('<script');
    expect(xml).toContain(`<${tag}>${ESCAPED}</${tag}>`);
  });

  it('sayısal alanların çıktısı değişmez (sıfır ve boş değer dahil)', () => {
    const xml = build().generateTakipTalebiXml(data);
    for (const line of [
      '<Amount>1000</Amount>', '<Principal>1000</Principal>', '<Interest>0</Interest>', '<Fees>0</Fees>',
      '<Total>1000</Total>', '<Rate>24</Rate>', '<VariableRate>undefined</VariableRate>',
    ]) expect(xml).toContain(line);
  });

  it('olağan türlerde çıktı değişmez', () => {
    const xml = build().generateTakipTalebiXml(data);
    expect(xml).toContain('<Creditor type="INDIVIDUAL">');
    expect(xml).toContain('<Debtor type="INDIVIDUAL" role="ASIL_BORCLU">');
  });
});
