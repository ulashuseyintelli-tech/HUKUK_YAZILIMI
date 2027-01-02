import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CaseInstrumentInputDto, DueDto } from '../../case/dto/case.dto';
import { assertKurusAmount, SUB_KURUS_AMOUNT_MESSAGE } from '../claim-amount.validator';
import { CreateClaimItemDto, UpdateClaimItemDto } from '../dto/claim-item.dto';
import {
  claimItemCreationAmounts,
  claimItemNormalUpdateAmounts,
} from '../claim-item-amount-contract';

describe('ClaimItem three-amount contract', () => {
  it.each([1250, 0])('initializes provenance, canonical and mirror amounts from %s', (value) => {
    expect(claimItemCreationAmounts(value)).toEqual({
      originalAmount: value,
      demandedAmount: value,
      amount: value,
    });
  });

  it.each([1250, 0])('normal update mirrors canonical amount without emitting provenance for %s', (value) => {
    const update = claimItemNormalUpdateAmounts(value);

    expect(update).toEqual({ demandedAmount: value, amount: value });
    expect(update).not.toHaveProperty('originalAmount');
  });
});

describe('kuruştan küçük basamak', () => {
  const errorsOf = (type: new () => object, amount: number) => validateSync(plainToInstance(type, { amount })).filter((e) => e.property === 'amount').flatMap((e) => Object.values(e.constraints ?? {}));
  it.each<[string, new () => object]>([['alacak kalemi ekleme', CreateClaimItemDto], ['alacak kalemi düzeltme', UpdateClaimItemDto], ['dosya açılışı', DueDto], ['çek / senet', CaseInstrumentInputDto]])('%s: 1.234,567 reddedilir', (_ad, type) => {
    expect(errorsOf(type, 1234.567)).toEqual([SUB_KURUS_AMOUNT_MESSAGE]);
    for (const amount of [1234.57, 1234.5, 0.1 + 0.2, 9999999999999.99]) expect(errorsOf(type, amount)).toEqual([]);
  });

  it('gövdesi denetlenmeyen ekleme uçları serviste aynı kuralı uygular', () => {
    expect(() => assertKurusAmount(10.005)).toThrow(SUB_KURUS_AMOUNT_MESSAGE);
    expect(() => assertKurusAmount(10.01)).not.toThrow();
  });
});
