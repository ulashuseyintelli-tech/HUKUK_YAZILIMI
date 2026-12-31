import { MIXED_INTEREST_PENDING_MESSAGE, mixedInterestPendingMessage, SIDE_INTEREST_PENDING_MESSAGE, splitInterestDemand, withSplitInterestSentence } from '../split-interest-sentence';
import { readApprovedTexts } from '../document-text-approval';
import { TemplateEngineService } from '../template-engine.service';

/** Soru 53-A (owner kararı 27.12.2026): ayrı hesap ve ayrı cümle; saf kurallar. HTTP karşılığı: mixed-interest-demand.http spec'i. */
const FAIZLI = { interestAccrualStatus: 'ACCRUES', interestType: 'YASAL' };
const FAIZSIZ = { interestAccrualStatus: 'NO_INTEREST' };

describe('faizli ve faizsiz kalemin ayrı hesabı', () => {
  it('cümlenin metni için onay kaydı yoksa yol kapalıdır', async () => {
    for (const db of [{}, { documentTextApproval: { findMany: async () => [] } }]) expect((await readApprovedTexts(db as never, 'buro')).size).toBe(0);
  });

  it('iki kısım kuruşu kuruşuna ayrı toplanır ve toplamı korur', () => {
    const split = splitInterestDemand([
      { type: 'PRINCIPAL', amount: 0.1, ...FAIZLI }, { type: 'PRINCIPAL', amount: 0.2, ...FAIZLI },
      { type: 'EXPENSE', amount: 777.43, ...FAIZSIZ }, { type: 'INTEREST', amount: 10, ...FAIZSIZ },
    ]);
    expect(split).toEqual({ withInterest: { amount: 0.3, labels: ['Asıl Alacak'] }, withoutInterest: { amount: 787.43, labels: ['Masraf', 'İşlemiş Faiz'] } });
  });

  it.each([
    ['hiçbir kalem faiz istemiyor', [{ type: 'PRINCIPAL', amount: 1, ...FAIZSIZ }], false],
    ['yalnız faizli asıl alacak', [{ type: 'PRINCIPAL', amount: 1, ...FAIZLI }], false],
    ['faizli asıl alacak + işlemiş faiz', [{ type: 'PRINCIPAL', amount: 1, ...FAIZLI }, { type: 'INTEREST', amount: 1 }], false],
    ['faizli asıl alacak + faizsiz masraf', [{ type: 'PRINCIPAL', amount: 1, ...FAIZLI }, { type: 'EXPENSE', amount: 1, ...FAIZSIZ }], true],
    ['yalnız faizli cezai şart', [{ type: 'PENALTY', amount: 1, ...FAIZLI }], true],
  ])('karma mı: %s', (_ad, items, karma) => expect(splitInterestDemand(items) !== null).toBe(karma));

  it.each<[string, Array<{ type: string; amount: number }>, string]>([
    ['faizsiz masraf var', [{ type: 'PRINCIPAL', amount: 1, ...FAIZLI }, { type: 'EXPENSE', amount: 1, ...FAIZSIZ }], MIXED_INTEREST_PENDING_MESSAGE],
    ['bütün kalemler faizli', [{ type: 'PRINCIPAL', amount: 1, ...FAIZLI }, { type: 'ATTORNEY_FEE', amount: 1, ...FAIZLI }], SIDE_INTEREST_PENDING_MESSAGE],
    ['faizli kalemlerin yanında yalnız işlemiş faiz', [{ type: 'PRINCIPAL', amount: 1, ...FAIZLI }, { type: 'ATTORNEY_FEE', amount: 1, ...FAIZLI }, { type: 'INTEREST', amount: 1 }], SIDE_INTEREST_PENDING_MESSAGE],
  ])('belge neden bekliyor: %s', (_ad, items, neden) => expect(mixedInterestPendingMessage(items)).toBe(neden));

  it('altı takip talebi şablonunun cümlesi de ayrılır; saklı haklar, TBK 100, çek tazminatı ve devam eden nafaka isteği düşmez', () => {
    const service = new TemplateEngineService({} as never, {} as never, { log: jest.fn() } as never);
    const split = splitInterestDemand([{ type: 'PRINCIPAL', amount: 100000, ...FAIZLI }, { type: 'EXPENSE', amount: 50000, ...FAIZSIZ }])!;
    const templates = [...(service as unknown as { templates: Map<string, { content: string }> }).templates].filter(([code]) => code.startsWith('ORNEK_1_'));
    expect(templates).toHaveLength(6);
    for (const [code, { content }] of templates) {
      // Belgenin geçtiği yol: faiz cümlesi doldurulur, sonra faizli ve faizsiz kısım ayrılır
      const text = (service as unknown as { interestText(t: string, d: unknown): string }).interestText(content, {
        interestInfo: { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true, accrual: 'ACCRUES' }, interestSplit: split, totals: { currency: 'TRY' },
      });
      expect({
        code, eski: text.includes('faizi ile tahsili'), faizli: text.includes('yalnız 100.000,00 TL tutarındaki kısmına (Asıl Alacak) '), faizsiz: text.includes('Kalan 50.000,00 TL (Masraf) için faiz istenmemektedir.'),
        hak: text.includes('talep hakkımız saklıdır)'), tbk: text.includes('TBK. 100.mad.') === content.includes('TBK. 100.mad.'),
        tazminat: text.includes('%10 çek tazminatı ile tahsili') === (code === 'ORNEK_1_KAMBIYO_CEK'), nafaka: text.includes('devam eden aylık nafaka') === content.includes('devam eden aylık nafaka'),
      }).toEqual({ code, eski: false, faizli: true, faizsiz: true, hak: true, tbk: true, tazminat: true, nafaka: true });
    }
  });

  it('cümlesi tamamlanmayan çok uzun metin takılmadan ve değişmeden geçer', () => {
    const split = splitInterestDemand([{ type: 'PRINCIPAL', amount: 100000, ...FAIZLI }, { type: 'EXPENSE', amount: 50000, ...FAIZSIZ }])!;
    const head = 'icra gideri, vek.ücr. ve vade tarihinden itibaren asıl alacağa işleyecek ';
    for (const text of [head + ' faizi ile tahsilia'.repeat(200_000), head + ' faizi ile tahsili'.repeat(200_000), head.repeat(50_000)]) {
      const started = process.hrtime.bigint();
      expect(withSplitInterestSentence(text, split, String) === text).toBe(true);
      expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(2_000);
    }
  });
});
