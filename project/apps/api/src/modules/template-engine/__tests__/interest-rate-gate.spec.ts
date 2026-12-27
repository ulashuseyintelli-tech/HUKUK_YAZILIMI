import { isInterestDemanded, printsInterestDemand, withoutInterestDemand } from '../interest-rate-gate';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { verifiedInterestRate } from '../verified-interest-rate';

/** Soru 6-A (owner kararı 27.12.2026): saf kurallar ve tek açılış noktası. HTTP karşılığı: interest-rate-unverified.http spec'i. */
jest.mock('../verified-interest-rate', () => ({ verifiedInterestRate: jest.fn() }));
const kaynak = verifiedInterestRate as jest.MockedFunction<typeof verifiedInterestRate>;
const gercekKaynak = jest.requireActual<typeof import('../verified-interest-rate')>('../verified-interest-rate').verifiedInterestRate;

const taslak = (interestInfo: TemplateData['interestInfo'], over: Partial<TemplateData> = {}): TemplateData => ({
  fileNumber: 'T', filingDate: '2026-02-01', executionOffice: { name: '', city: '' }, creditors: [], lawyers: [], debtors: [],
  claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency: 'TRY' }],
  totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
  interestInfo, caseType: 'ILAMSIZ', subCategory: 'GENEL', executionPath: 'HACIZ', ...over,
});
const EKRAN = { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true } as const;

describe('faiz oranı kapısı', () => {
  const service = new TemplateEngineService({} as never, { log: jest.fn() } as never);

  it('açılış noktası kapalı: hiçbir tür, para birimi ve gün için oran vermez', async () => {
    for (const type of ['YASAL', 'TICARI', 'AVANS', 'SABIT', 'TEMERRUT']) {
      for (const currency of ['TRY', 'USD']) expect(await gercekKaynak({ type, currency, date: '2026-12-27' })).toBeNull();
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
    expect((['TEXT', 'PDF', 'DOCX', 'UDF', 'XML'] as const).map((f) => printsInterestDemand('odeme-emri', f))).toEqual([false, false, false, true, true]);
  });

  it.each(['KAMBIYO_CEK', 'KAMBIYO_SENET'])('dosyasız kambiyo taslağının metni oran yokken üretilmez (54-A): %s', async (subCategory) => {
    kaynak.mockResolvedValue(null);
    await expect(service.withDraftInterest(taslak({ type: 'TICARI', description: '', variableRate: true }, { subCategory }), 'TEXT')).rejects.toMatchObject({ response: { code: 'FAIZ_ORANI_DOGRULANMADI' } });
  });

  it('hiçbir takip talebi şablonunda faiz isteği kalmaz; çek tazminatı isteği korunur', () => {
    const templates = [...(service as unknown as { templates: Map<string, { content: string }> }).templates].filter(([code]) => code.startsWith('ORNEK_1_'));
    expect(templates).toHaveLength(6);
    for (const [code, { content }] of templates) {
      const text = withoutInterestDemand(content);
      expect({ code, kalan: /faizi ile|asıl alacağa işleyecek|oranlarındaki artış|interestInfo/.test(text), degisti: text !== content }).toEqual({ code, kalan: false, degisti: true });
      expect(text.includes('%10 çek tazminatı ile tahsili')).toBe(code === 'ORNEK_1_KAMBIYO_CEK');
    }
  });

  it('açılış noktası oran verdiğinde yol kendiliğinden açılır; ekranın oranı değil kaynağın oranı basılır', async () => {
    kaynak.mockResolvedValue(31.5);
    const data = await service.withDraftInterest(taslak(EKRAN), 'TEXT');
    expect(kaynak).toHaveBeenLastCalledWith({ type: 'YASAL', currency: 'TRY', date: '2026-02-01' });
    const { content } = service.generateTakipTalebi(data);
    expect(content).toContain('YILLIK %31,50 (YASAL)');
    expect(content).not.toContain('24,00');
    expect(service.generateTakipTalebiXml(data)).toContain('<Rate>31.5</Rate>');
  });

  it('kaynakta o tür / gün için kayıt yoksa üretilmez; biçimli belge oran uydurmaz', async () => {
    kaynak.mockResolvedValue(null);
    await expect(service.withDraftInterest(taslak(EKRAN), 'PDF')).rejects.toMatchObject({ response: { code: 'FAIZ_ORANI_DOGRULANMADI' } });
    await expect(service.generateTakipTalebiPdf(taslak({ type: 'YASAL', description: '', variableRate: true }))).rejects.toMatchObject({ response: { code: 'FAIZ_ORANI_DOGRULANMADI' } });
  });
});
