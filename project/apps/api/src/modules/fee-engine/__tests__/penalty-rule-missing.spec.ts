/**
 * Ceza / tazminat hesabı — tarife, kural ya da oran yokken 0 verilmez; tutar yerine neden döner (KAYNAK-2027 A2).
 */
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { ClaimEngineService } from '@/modules/claim-engine/claim-engine.service';
import { ClaimItemService } from '@/modules/claim-item/claim-item.service';
import { FeeEngineController } from '../fee-engine.controller';
import { FeeEngineService } from '../fee-engine.service';

const PENALTIES = {
  bad_check_compensation: { defaultRate: 0.1, maxRate: 0.2, label: 'Karşılıksız Çek Tazminatı' },
  contractual_penalty: { defaultRate: null, maxRate: null, label: 'Cezai Şart' },
};
const feeEngine = (tariff: unknown) => new FeeEngineService({ getTariff: () => tariff, getActiveTariff: () => tariff } as never);
const controller = (tariff: unknown) => new FeeEngineController(feeEngine(tariff));
const codeOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    const known = error instanceof UnprocessableEntityException || error instanceof BadRequestException;
    return known ? (error.getResponse() as { code: string }).code : error;
  }
  return 'HATA YOK';
};

describe('POST /fee-engine/calculate-penalty', () => {
  const body = (over: object = {}) => ({ penaltyType: 'bad_check_compensation', principalAmount: 777.43, ...over });

  it('yılın tarifesi yoksa 422 ve sade neden; 0 dönmez', () => {
    expect(codeOf(() => controller(null).calculatePenalty(body()))).toBe('TARIFF_NOT_FOUND');
    expect(() => controller(null).calculatePenalty(body({ customRate: 0.1 }))).toThrow(/yılı harç ve masraf tarifesi kayıtlı değil/);
  });

  it('tarifede ceza kalemi ya da oranı yoksa 422', () => {
    const current = controller({ year: 2027, penalties: PENALTIES });
    expect(codeOf(() => current.calculatePenalty(body({ penaltyType: 'bilinmeyen' })))).toBe('TARIFF_ITEM_MISSING');
    expect(codeOf(() => current.calculatePenalty(body({ penaltyType: 'contractual_penalty' })))).toBe('TARIFF_ITEM_MISSING');
  });

  it.each([undefined, null, Number.NaN, -1, '777'])('geçersiz anapara (%p) → 400', (principalAmount) => {
    expect(codeOf(() => controller({ year: 2027, penalties: PENALTIES }).calculatePenalty(body({ principalAmount }) as never))).toBe('PENALTY_INPUT_INVALID');
  });

  it('dönen oran gerçekten uygulanan orandır (tarife oranı, sınır, sözleşme oranı)', () => {
    const current = controller({ year: 2027, penalties: { ...PENALTIES, bad_check_compensation: { ...PENALTIES.bad_check_compensation, defaultRate: 0.12 } } });
    expect(current.calculatePenalty(body())).toEqual({ amount: 93.29, penaltyType: 'bad_check_compensation', rate: 0.12 });
    expect(current.calculatePenalty(body({ customRate: 0.3 }))).toMatchObject({ amount: 155.49, rate: 0.2 });
    expect(current.calculatePenalty(body({ customRate: 0 }))).toMatchObject({ amount: 0, rate: 0 });
    expect(current.calculatePenalty(body({ penaltyType: 'contractual_penalty', customRate: 0.05 }))).toMatchObject({ amount: 38.87, rate: 0.05 });
  });
});

describe('POST /claim-engine/calculate-penalty ve POST /claim-items/calculate-check-penalty', () => {
  const engine = (rules: unknown) => Object.assign(Object.create(ClaimEngineService.prototype), { rules }) as ClaimEngineService;
  const RULES = { penalty_calculators: { bad_check_compensation: { default_rate: 0.1, max_rate: 0.2 }, oransiz: { default_rate: null } } };

  it('kural dosyası, hesap kuralı ya da oran yoksa 422; 0 dönmez', () => {
    expect(codeOf(() => engine(null).calculatePenalty('bad_check_compensation', 777.43))).toBe('PENALTY_RULE_MISSING');
    expect(codeOf(() => engine(RULES).calculatePenalty('bilinmeyen', 777.43))).toBe('PENALTY_RULE_MISSING');
    expect(codeOf(() => engine(RULES).calculatePenalty('oransiz', 777.43))).toBe('PENALTY_RULE_MISSING');
    expect(codeOf(() => engine(RULES).calculatePenalty('bad_check_compensation', undefined as never))).toBe('PENALTY_INPUT_INVALID');
  });

  it('kural varsa hesap aynıdır; üst sınırı olmayan kuralda da sayı üretilir', () => {
    expect(engine(RULES).calculatePenalty('bad_check_compensation', 777.43)).toBe(77.74);
    expect(engine({ penalty_calculators: { sinirsiz: { default_rate: 0.1 } } }).calculatePenalty('sinirsiz', 1000)).toBe(100);
  });

  it('kural motoru yoksa çek tazminatı koddaki sabit oranla hesaplanmaz', async () => {
    const service = Object.create(ClaimItemService.prototype) as ClaimItemService;
    await expect(service.calculateCheckPenalty(777.43)).rejects.toMatchObject({ response: { code: 'PENALTY_RULE_MISSING' } });
  });
});
