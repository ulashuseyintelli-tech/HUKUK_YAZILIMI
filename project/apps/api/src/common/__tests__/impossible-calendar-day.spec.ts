/**
 * Takvimde olmayan gün (ör. 2026-02-30) hesap ve faiz uçlarında 400 alır. `new Date` böyle bir günü sessizce ileri kaydırır
 * (2 Mart); hesap o zaman istenmeyen bir güne yapılır.
 */
// CaseController grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));

import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PaymentPreviewRequestDto } from '../../modules/case/dto/payment-preview.dto';
import { CreateCaseDto } from '../../modules/case/dto/case.dto';
import { AutoGenerateClaimItemsDto, ClaimRateRowDto, CreateClaimItemDto, PaymentConversionDto, Ttk1530TermsDto, UpdateClaimItemDto } from '../../modules/claim-item/dto/claim-item.dto';
import { CreateCollectionDto, UpdateCollectionDto } from '../../modules/collection/dto/collection.dto';
import { CloseSecurityDepositDto, CreateSecurityDepositDto } from '../../modules/case-security-deposit/case-security-deposit.dto';
import { CreateClientInfoRequestDto } from '../../modules/address-discovery/dto/client-info-request.dto';
import { CreateClientApprovalRequestDto } from '../../modules/client-approval/dto/client-approval.dto';
import { CreateClientIntakeLinkDto, CreateClientWorkspaceIntakeLinkDto } from '../../modules/client-intake-link/dto/client-intake-link.dto';
import { OfficeContactGrantDto } from '../../modules/office/dto/office-contact.dto';
import { UpdateTaskDto } from '../../modules/task/dto/task.dto';
import { BadRequestException } from '@nestjs/common';
import { BalanceDisplayShadowDiffController } from '../../modules/balance-display-shadow-diff/balance-display-shadow-diff.controller';
import { BalanceShadowCompareController } from '../../modules/balance-shadow-compare/balance-shadow-compare.controller';
import { CalcPreviewService } from '../../modules/calc-preview/calc-preview.service';
import { CaseController } from '../../modules/case/case.controller';
import { ClaimItemController } from '../../modules/claim-item/claim-item.controller';
import { ClientStatementNativeService } from '../../modules/client-statement/client-statement-native.service';
import { ClientStatementService } from '../../modules/client-statement/client-statement.service';
import { CollectionController } from '../../modules/collection/collection.controller';
import { InterestEngineController } from '../../modules/interest-engine/interest-engine.controller';
import { CaseBalanceService } from '../../modules/interest-engine/orchestration/case-balance.service';
import { SummaryEngineController } from '../../modules/summary-engine/summary-engine.controller';
import { GenerateTakipTalebiDto } from '../../modules/template-engine/template-engine.controller';
import { toTurkeyCalendarDay } from '../turkey-calendar';

type Spy = jest.Mock;
type Call = (service: Spy, day?: string) => unknown;
const at = (target: { prototype: object }, method: string, self: (service: Spy) => object, args: (day?: string) => unknown[]): Call =>
  (service, day) => (target.prototype as Record<string, (...input: unknown[]) => unknown>)[method].apply(self(service), args(day));
const byCase = (day?: string) => ['t1', 'c1', day];

const ENDPOINTS: Array<[string, Call]> = [
  ['GET /cases/:id/calculation-summary', at(CaseController, 'getCalculationSummary', (s) => ({ caseService: { getCalculationSummary: s } }), byCase)],
  ['GET /interest-engine/case/:id/balance', at(InterestEngineController, 'getCaseBalance', (s) => ({ caseBalance: { computeCaseBalance: s } }), byCase)],
  ['GET /interest-engine/case/:id/balance/display', at(InterestEngineController, 'getCaseBalanceDisplay', (s) => ({ caseBalance: { computeCaseBalance: s } }), byCase)],
  ['GET …/balance/display/shadow-diff', at(BalanceDisplayShadowDiffController, 'getShadowDiff', (s) => ({ shadowDiff: { compare: s } }), byCase)],
  ['GET /balance-compare/case/:id', at(BalanceShadowCompareController, 'getShadowCompare', (s) => ({ compareService: { compare: s } }), byCase)],
  ['GET /claim-items/case/:id/summary', at(ClaimItemController, 'getClaimSummary', (s) => ({ service: { getClaimSummary: s } }), byCase)],
  ['GET /collections/cover/:id', at(CollectionController, 'calculateCover', (s) => ({ collectionService: { calculateCover: s } }), byCase)],
  ['GET /summary-engine/case/:id', at(SummaryEngineController, 'getCaseSummary', (s) => ({ service: { calculateSummary: s } }), byCase)],
];
const STOP = new Error('servise ulaştı');

describe('takvimde olmayan gün', () => {
  describe.each(ENDPOINTS)('%s', (_name, call) => {
    it.each(['2026-02-30', '2026-02-30T10:00:00Z', '2026-13-01', 'dün'])('%s → 400, hesap başlamaz', async (day) => {
      const service = jest.fn(async () => { throw STOP; });
      await expect((async () => call(service, day))()).rejects.toBeInstanceOf(BadRequestException);
      expect(service).not.toHaveBeenCalled();
    });

    it('geçerli gün ve verilmeyen gün servise ulaşır', async () => {
      const service = jest.fn(async () => { throw STOP; });
      await expect((async () => call(service, '2028-02-29'))()).rejects.toBe(STOP);
      await expect((async () => call(service))()).rejects.toBe(STOP);
      expect(service).toHaveBeenCalledTimes(2);
    });
  });

  it('dosya bakiyesi, hangi yoldan çağrılırsa çağrılsın, olmayan günde hesap yapmaz', async () => {
    const findFirst = jest.fn(async () => null);
    const service = new CaseBalanceService({ case: { findFirst } } as never, {} as never, {} as never);
    await expect(service.computeCaseBalance('t1', 'c1', '2026-02-30')).rejects.toBeInstanceOf(BadRequestException);
    expect(findFirst).not.toHaveBeenCalled();
    expect((await service.computeCaseBalance('t1', 'c1', '2026-02-28')).asOfDate).toBe('2026-02-28');
  });

  it('hafif ön izleme olmayan günü hata olarak bildirir', () => {
    const validate = (startDate: string, endDate: string) =>
      (CalcPreviewService.prototype as unknown as { validateRequest(r: object): Array<{ code: string }> })
        .validateRequest({ principalAmount: 1, interestType: 'YASAL', startDate, endDate }).map((e) => e.code);
    expect(validate('2026-02-30', '2026-04-01')).toEqual(['INVALID_DATES']);
    expect(validate('2026-01-01', '2026-04-31')).toEqual(['INVALID_DATES']);
    expect(validate('2026-01-01', '2026-04-30')).toEqual([]);
  });

  it('müvekkil ekstresi dönemi olmayan günle açılmaz', () => {
    const parse = (start: string, end: string) =>
      (ClientStatementService.prototype as unknown as { parsePeriod(s: string, e: string): { periodEnd: Date } }).parsePeriod(start, end);
    expect(() => parse('2026-02-01', '2026-02-30')).toThrow(BadRequestException);
    const native = (ClientStatementNativeService.prototype as unknown as { period(i: object): object });
    expect(() => native.period({ periodStart: '2026-02-01', periodEnd: '2026-02-30' })).toThrow(BadRequestException);
    expect(parse('2026-02-01', '2026-02-28').periodEnd.toISOString()).toBe('2026-02-28T00:00:00.000Z');
  });

  it('saatli girdide de gün takvimde olmalıdır', () => {
    expect(toTurkeyCalendarDay('2026-02-30T01:30:00+03:00')).toBeNull();
    expect(toTurkeyCalendarDay('2026-02-28T22:30:00Z')).toBe('2026-03-01');
  });
});

// Saklanan günler de motorun girdisidir: 30 Şubat başlangıç ya da ödeme günü 2 Mart olarak yazılmaz
describe('kayda giren günler takvimde olmalı', () => {
  const invalid = (Dto: new () => object, field: string, value: string) =>
    validateSync(plainToInstance(Dto, { [field]: value }) as object).some((error) => error.property === field);

  it.each([
    [CreateClaimItemDto, 'interestStartDate'], [CreateClaimItemDto, 'interestEndDate'], [CreateClaimItemDto, 'dueDate'], [CreateClaimItemDto, 'issueDate'],
    [UpdateClaimItemDto, 'interestStartDate'], [UpdateClaimItemDto, 'dueDate'],
    [CreateCollectionDto, 'date'], [CreateCaseDto, 'startDate'], [PaymentPreviewRequestDto, 'paymentDate'],
  ] as Array<[new () => object, string]>)('%p %s', (Dto, field) => {
    for (const day of ['2026-02-30', '2026-02-30T10:00:00.000Z', '2026-04-31']) expect({ day, invalid: invalid(Dto, field, day) }).toEqual({ day, invalid: true });
    for (const day of ['2028-02-29', '2026-03-02T00:00:00.000Z', '2026-03-02T00:00:00+03:00']) expect({ day, invalid: invalid(Dto, field, day) }).toEqual({ day, invalid: false });
  });

  // Kur gününde saati fx-claim.ts geri çevirir; dönüştürmek o kuralı atlatırdı
  const AS_WRITTEN = ['exchangeDate'];
  // V-1: günü yazan gövdelerde eksik ya da ISO dışı gün geçmez; saatli gün Türkiye gününe iner
  it.each([
    [CreateCollectionDto, 'date'], [CreateCollectionDto, 'valueDate'], [UpdateCollectionDto, 'date'], [CreateSecurityDepositDto, 'depositedAt'], [CloseSecurityDepositDto, 'closedAt'],
    [CreateCaseDto, 'startDate'], [CreateCaseDto, 'exchangeDate'], [CreateClaimItemDto, 'dueDate'], [CreateClaimItemDto, 'issueDate'], [CreateClaimItemDto, 'interestStartDate'], [UpdateClaimItemDto, 'dueDate'], [UpdateClaimItemDto, 'interestEndDate'],
    [AutoGenerateClaimItemsDto, 'issueDate'], [ClaimRateRowDto, 'validFrom'], [PaymentConversionDto, 'rateDate'], [Ttk1530TermsDto, 'basisDate'],
  ] as Array<[new () => object, string]>)('%p %s: tam gün', (Dto, field) => {
    for (const day of ['2026', '2026-01', '20260115', '2026-W03', '2026-015', '01.02.2026', 'Jan 15 2026', '1', 5, ['2026-01-15'], {}]) expect({ day, invalid: invalid(Dto, field, day as string) }).toEqual({ day, invalid: true });
    const read = (value: unknown) => (plainToInstance(Dto, { [field]: value }) as Record<string, unknown>)[field];
    expect([read('2026-01-15'), read('2026-01-15T12:00:00.000Z'), read('2026-01-01T23:30:00Z'), read(null)]).toEqual(AS_WRITTEN.includes(field) ? ['2026-01-15', '2026-01-15T12:00:00.000Z', '2026-01-01T23:30:00Z', null] : ['2026-01-15', '2026-01-15', '2026-01-02', null]);
  });
});

describe('taslak takip belgesine basılan günler', () => {
  const draft = (day: unknown): Record<string, object> => ({
    filingDate: { filingDate: day }, 'claimItems.dueDate': { claimItems: [{ type: 'PRINCIPAL', description: 'Sentetik', amount: 777.43, currency: 'TRY', dueDate: day }] }, 'sourceDocument.date': { sourceDocument: { type: 'SENET', date: day } },
  });
  const read = (field: string, day: unknown) => {
    const dto = plainToInstance(GenerateTakipTalebiDto, draft(day)[field]);
    const invalid = JSON.stringify(validateSync(dto).filter((error) => error.property === field.split('.')[0])).includes('isIsoCalendarDay');
    return [invalid, { filingDate: dto.filingDate, 'claimItems.dueDate': dto.claimItems?.[0].dueDate, 'sourceDocument.date': dto.sourceDocument?.date }[field]];
  };

  it.each(['filingDate', 'claimItems.dueDate', 'sourceDocument.date'])('%s: bozuk gün geri çevrilir, saatli gün Türkiye gününe iner, boş değer eskisi gibi geçer', (field) => {
    for (const day of ['2026', '20260115', '2026-02-30', 'Feb 30 2026', '01.02.2026', 'dün']) expect([day, read(field, day)[0]]).toEqual([day, true]);
    expect(['2026-01-15', '2026-01-01T23:30:00Z', ''].map((day) => read(field, day))).toEqual([[false, '2026-01-15'], [false, '2026-01-02'], [false, '']]);
  });
});

describe('saat taşıyan alanlar', () => {
  const FIELDS: Array<[string, new () => object, string]> = [
    ['bilgi isteği bağlantısının bitişi', CreateClientInfoRequestDto, 'intakeExpiresAt'], ['müvekkil onayının bitişi', CreateClientApprovalRequestDto, 'expiresAt'],
    ['form bağlantısının bitişi', CreateClientIntakeLinkDto, 'expiresAt'], ['form bağlantısının bitişi (çalışma alanı)', CreateClientWorkspaceIntakeLinkDto, 'expiresAt'],
    ['iletişim izninin başlangıcı', OfficeContactGrantDto, 'validFrom'], ['iletişim izninin bitişi', OfficeContactGrantDto, 'validUntil'], ['görevin son tarihi', UpdateTaskDto, 'dueDate'],
  ];
  const errors = (type: new () => object, field: string, value: unknown) => validateSync(plainToInstance(type, { [field]: value })).filter((error) => error.property === field);

  it.each(FIELDS)('%s: bozuk ya da eksik gün geri çevrilir, saat gönderildiği gibi kalır', (_name, type, field) => {
    for (const day of ['2026', '2026-01', '20260115', '2026-W03', '2026-015', '2026-02-30', '01.02.2026', 'dün']) expect([day, errors(type, field, day).length]).toEqual([day, 1]);
    for (const value of ['2026-01-15', '2026-01-15T20:59:59.999Z', '2026-01-15T23:59:59+03:00']) {
      expect([value, errors(type, field, value)]).toEqual([value, []]);
      expect((plainToInstance(type, { [field]: value }) as Record<string, unknown>)[field]).toBe(value);
    }
  });
});
