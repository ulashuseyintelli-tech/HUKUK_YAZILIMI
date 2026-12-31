import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import type { ProceedingKind } from '../template-case-classification';
import { sentetikOran } from './sentetik-oran';

/** Metin belgelerinde çözülmemiş yer tutucu ya da koşul işareti kalmaz. Bütün değerler sentetiktir. */

const AVUKAT = { name: 'Av.Sentetik Vekil', barNumber: '1', barCity: 'Ankara' };
const veri = (over: Partial<TemplateData> = {}): TemplateData => ({
  fileNumber: 'T-1', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik İcra', city: 'Ankara' },
  creditors: [{ type: 'COMPANY', name: 'Sentetik Alacaklı A.Ş.' }], lawyers: [AVUKAT], debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu' }],
  claimItems: [{ type: 'CHECK_PENALTY', description: 'Sentetik kalem', amount: 100, currency: 'TRY' }],
  totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
  interestInfo: { type: 'YOK', description: '', variableRate: false, accrual: 'NO_INTEREST', demanded: false },
  caseType: 'GENERAL_EXECUTION', subCategory: 'GENEL', executionPath: 'HACIZ', ...over,
});
const DOLU: Partial<TemplateData> = {
  creditors: [{ type: 'COMPANY', name: 'Sentetik Alacaklı A.Ş.', taxNo: '1234567890', identityNo: '11111111111', address: 'Sentetik Sokak' }],
  lawyers: [{ ...AVUKAT, address: 'Sentetik Cadde', phone: '1', fax: '2', bankName: 'Sentetik Banka', iban: 'TR00' }],
  debtors: [{ type: 'COMPANY', name: 'Sentetik Borçlu', identityNo: '11111111111', taxNo: '1234567890', address: 'Sentetik Yol', role: 'Keşideci' }],
  claimItems: [{ type: 'PRINCIPAL', description: 'Sentetik kalem', amount: 100, currency: 'TRY', dueDate: '2026-01-01', interestAmount: 5, interestType: 'YASAL' }, { type: 'CHECK_PENALTY', description: 'Tazminat', amount: 10, currency: 'TRY' }],
  courtInfo: { name: 'Sentetik Mahkeme', caseNumber: '1', decisionNumber: '2', decisionDate: '2026-01-01', summary: 'Sentetik özet' },
  leaseInfo: { propertyAddress: 'Sentetik Taşınmaz' },
};
const HALLER: Array<[string, Partial<TemplateData>]> = [
  ['avukatsız', { lawyers: [] }],
  ['avukatın yalnız adı var', {}],
  ['avukatın banka bilgisi var', { lawyers: [{ ...AVUKAT, bankName: 'Sentetik Banka', iban: 'TR00' }] }],
  ['bütün bilgiler dolu', DOLU],
  ['bütün bilgiler dolu, avukatsız', { ...DOLU, lawyers: [] }],
  ['dövizli taslak, alacaklı ve borçlu yok', { isDraft: true, creditors: [], debtors: [], lawyers: [], totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'USD' } }],
  ['kira kaydı olmayan dosya', { lawyers: [], leaseInfo: undefined }],
];

const service = new TemplateEngineService({} as never, sentetikOran(), { log: jest.fn() } as never);
const templates = [...(service as unknown as { templates: Map<string, { content: string }> }).templates];
const render = (template: unknown, data: TemplateData): string => (service as unknown as { renderTemplate(t: unknown, d: TemplateData): string }).renderTemplate(template, data);

describe('metin şablonlarında kalıntı', () => {
  it.each(HALLER)('%s: hiçbir şablonda süslü ayraç kalmaz', (_ad, over) => {
    expect(templates.length).toBeGreaterThanOrEqual(12);
    const kalan = templates.flatMap(([code, template]) => (render(template, veri(over)).match(/\{\{[^\n]*?\}\}|\{\{|\}\}/g) ?? []).map((mark) => `${code}: ${mark}`));
    expect(kalan).toEqual([]);
  });

  it('avukatsız dosyada vekil satırı basılmaz; avukatlı dosyada basılır', () => {
    for (const kind of ['ILAMSIZ', 'KAMBIYO_CEK'] as ProceedingKind[]) {
      const proceedingKind = { proceedingKind: kind };
      expect(service.generateOdemeEmri(veri({ ...proceedingKind, lawyers: [] })).content).not.toMatch(/VEKILI|Av\./);
      expect(service.generateOdemeEmri(veri(proceedingKind)).content).toContain('VEKILI          : Av. Sentetik Vekil');
    }
    expect(service.generateTakipTalebi(veri({ proceedingKind: 'ILAMSIZ', lawyers: [] })).content).not.toMatch(/Telefon|Banka Hesabı|Av\./);
  });

  it('çözülmemiş yer tutucusu kalan belge verilmez', () => {
    expect(() => render({ content: 'Sayın {{tanimsiz.alan}}' }, veri())).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'SABLON_ALANI_BOS_KALDI' }) }));
  });
});
