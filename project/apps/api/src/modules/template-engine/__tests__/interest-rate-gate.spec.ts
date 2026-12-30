import { isInterestDemanded, printsInterestDemand } from '../interest-rate-gate';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { InterestTypeCode } from '../../interest-engine/types/domain.types';
import { sentetikOran } from './sentetik-oran';

/** Soru 6-A (owner kararı 27.12.2026): saf kurallar ve hesap motorunun oran kaynağına bağlanan taslak. HTTP karşılığı: interest-rate-unverified.http spec'i. */

const taslak = (interestInfo: TemplateData['interestInfo'], over: Partial<TemplateData> = {}): TemplateData => ({
  fileNumber: 'T', filingDate: '2026-02-01', executionOffice: { name: '', city: '' }, creditors: [], lawyers: [], debtors: [],
  claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency: 'TRY' }],
  totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
  interestInfo, caseType: 'ILAMSIZ', subCategory: 'GENEL', executionPath: 'HACIZ', ...over,
});
const EKRAN = { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true } as const;

describe('faiz oranı kapısı', () => {
  const kaynak = (yasal?: number) => sentetikOran({ [InterestTypeCode.LEGAL_3095]: yasal, [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: undefined });
  const servis = (oran = kaynak()) => new TemplateEngineService({} as never, oran, { log: jest.fn() } as never);
  const service = servis();
  const ORAN_YOK = { response: { code: 'INTEREST_RATE_UNAVAILABLE' } };

  it('doğrulanmış oran satırı yokken hiçbir tür ve para biriminde takip talebi taslağı üretilmez', async () => {
    for (const type of ['YASAL', 'TICARI', 'AVANS', 'SABIT', 'TEMERRUT']) {
      for (const currency of ['TRY', 'USD']) {
        const veri = taslak({ type, description: '', variableRate: true }, { totals: { principal: 100, interest: 0, fees: 0, total: 100, currency }, claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency }] });
        await expect(service.resolveDraftInterest(veri, 't1')).rejects.toMatchObject(ORAN_YOK);
      }
    }
  });

  it.each([
    ['asıl alacak belirlenmemiş', [{ type: 'PRINCIPAL' }], true],
    ['asıl alacak faiz işlemez', [{ type: 'PRINCIPAL', interestAccrualStatus: 'NO_INTEREST' }], false],
    ['kira alacağı belirlenmemiş', [{ type: 'KIRA_ALACAGI', interestAccrualStatus: 'UNKNOWN' }], true],
    ['masraf faiz işler', [{ type: 'EXPENSE', interestAccrualStatus: 'ACCRUES' }], true],
    ['masraf belirlenmemiş', [{ type: 'EXPENSE', interestAccrualStatus: 'UNKNOWN' }], false],
    ['yan alacak belirlenmemiş, faiz türü seçili', [{ type: 'ATTORNEY_FEE', interestAccrualStatus: 'UNKNOWN', interestType: 'YASAL' }], true],
    ['yan alacakta yalnız ayrıntılı tür', [{ type: 'PENALTY', interestAccrualStatus: 'UNKNOWN', interestType: null, interestTypeCode: 'CONTRACTUAL' }], true],
    ['faiz işlemez kaydı türden üstün', [{ type: 'PENALTY', interestAccrualStatus: 'NO_INTEREST', interestType: 'YASAL' }], false],
  ])('faiz isteği: %s', (_ad, items, beklenen) => expect(isInterestDemanded(items)).toBe(beklenen));

  it('faiz isteği taşıyan biçimler (takip türünden bağımsız: kambiyo metni de durur)', () => {
    expect((['TEXT', 'PDF', 'DOCX', 'UDF', 'XML'] as const).map((f) => printsInterestDemand('takip-talebi', f))).toEqual([true, true, true, true, true]);
    expect((['TEXT', 'PDF', 'DOCX', 'UDF', 'XML'] as const).map((f) => printsInterestDemand('odeme-emri', f))).toEqual([true, true, true, true, true]); // İİK m.60/2-1
    expect((['TEXT', 'PDF', 'DOCX', 'UDF', 'XML'] as const).map((f) => printsInterestDemand('icra-emri', f))).toEqual([true, true, true, true, true]); // takip talebindeki istek icra emrinde de yazar
  });

  it.each(['KAMBIYO_CEK', 'KAMBIYO_SENET'])('dosyasız kambiyo taslağının metni oran yokken üretilmez (54-A): %s', async (subCategory) => {
    await expect(service.resolveDraftInterest(taslak({ type: 'TICARI', description: '', variableRate: true }, { subCategory }), 't1')).rejects.toMatchObject(ORAN_YOK);
  });

  it('hiçbir takip talebi şablonunda faiz isteği kalmaz; çek tazminatı isteği korunur', () => {
    const templates = [...(service as unknown as { templates: Map<string, { content: string }> }).templates].filter(([code]) => code.startsWith('ORNEK_1_'));
    expect(templates).toHaveLength(6);
    for (const [code, { content }] of templates) {
      const text = (service as unknown as { interestText(t: string, d: TemplateData): string }).interestText(content, taslak({ type: 'YOK', description: '', variableRate: false, demanded: false }));
      expect({ code, kalan: /faizi ile|asıl alacağa işleyecek|oranlarındaki artış|interestInfo/.test(text), degisti: text !== content }).toEqual({ code, kalan: false, degisti: true });
      expect(text.includes('%10 çek tazminatı ile tahsili')).toBe(code === 'ORNEK_1_KAMBIYO_CEK');
    }
  });

  it('doğrulanmış satır varsa taslak açılır; ekranın oranı değil kaynağın oranı basılır', async () => {
    const oran = kaynak(31.5);
    const acik = servis(oran);
    const data = await acik.resolveDraftInterest(taslak(EKRAN), 't1');
    expect(oran.requireRateOnDate).toHaveBeenLastCalledWith({ tenantId: 't1', interestType: 'LEGAL_3095', currency: 'TRY', date: '2026-02-01' });
    const { content } = acik.generateTakipTalebi(data);
    expect(content).toContain('YILLIK %31,50 (YASAL)');
    expect(content).not.toContain('24,00');
    expect(acik.generateTakipTalebiXml(data)).toContain('<Rate>31.5</Rate>');
  });

  it.each<[TemplateData['proceedingKind'], string]>([['ILAMLI', 'ORNEK_4_ILAMLI'], ['NAFAKA', 'ORNEK_5_NAFAKA']])('%s icra emri takip talebindeki faiz isteğini aynı cümleyle yazar', async (proceedingKind, templateCode) => {
    const acik = servis(kaynak(31.5));
    const data = { ...(await acik.resolveDraftInterest(taslak(EKRAN), 't1')), proceedingKind, proceedingSelection: undefined };
    const icra = acik.generateIcraEmri(data);
    const faiz = /ve takip tarihinden itibaren .*?faizi ile tahsili/;
    expect(icra.templateCode).toBe(templateCode);
    expect(icra.content).toContain('Alacaklının takip talebindeki isteği: 100,00');
    expect(icra.content.match(faiz)?.[0]).toBeTruthy();
    expect(icra.content.match(faiz)![0]).toBe(acik.generateTakipTalebi(data).content.match(faiz)![0]);
  });

  it('icra emri: istenen faiz çözülemediyse durur, faiz istenmiyorsa cümle yazılmaz', () => {
    const metin = (interestInfo: TemplateData['interestInfo']) => service.generateIcraEmri(taslak(interestInfo, { proceedingKind: 'ILAMLI' })).content;
    expect(() => metin({ type: 'YASAL', description: '', variableRate: true })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'FAIZ_ORANI_DOGRULANMADI' }) }));
    expect(metin({ type: 'YOK', description: '', variableRate: false, demanded: false })).not.toMatch(/faiz|isteği/i);
  });

  it('kaynakta o tür / gün için kayıt yoksa üretilmez; biçimli belge oran uydurmaz', async () => {
    await expect(service.resolveDraftInterest(taslak(EKRAN), 't1')).rejects.toMatchObject(ORAN_YOK);
    await expect(service.generateTakipTalebiPdf(taslak({ type: 'YASAL', description: '', variableRate: true }))).rejects.toMatchObject({ response: { code: 'FAIZ_ORANI_DOGRULANMADI' } });
  });
});
