import { WorkflowStage } from '@prisma/client';
import { RuleContext, RuleEngine } from '../rule-engine.service';

/** Bekleme kuralları yalnız dosyadaki son kayıttan sayar; tebliği, sürenin dolduğunu ya da ödenmediğini bilmez ve söylemez. */
describe('Yanıt bekleyen dosyada otomatik uyarının gerekçesi', () => {
  const engine = new RuleEngine({} as never);
  const context = (days: number) => ({ currentStage: WorkflowStage.WAITING_RESPONSE, daysSinceLastAction: days, hasObjection: false, hasPayment: false, debtorAssets: [] }) as unknown as RuleContext;

  it.each([
    ['genel', 10, () => engine.evaluateRules(context(10))],
    ['kambiyo', 5, () => engine.evaluateKambiyoRules(context(5))],
    ['kira', 30, () => engine.evaluateRentalRules(context(30))],
  ])('%s: tebliğden, sürenin dolduğundan ya da tahliyeden söz etmez; avukat denetimi ister', async (_ad, days, run) => {
    const [rule] = await run();
    expect(rule.reason).toBe(`Dosyada ${days} gündür yeni kayıt yok; ödeme emrinin tebliğ günü ve süresi kontrol edilmeli.`);
    expect(rule.requiresObjectionReview).toBe(true);
  });
});
