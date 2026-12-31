import { ExchangeRateService } from '../../modules/exchange-rate/exchange-rate.service';
import { CalendarController } from '../../modules/calendar/calendar.controller';
import { CalendarService } from '../../modules/calendar/calendar.service';
import { GreetingService } from '../../modules/greeting/greeting.service';
import { ReportService } from '../../modules/report/report.service';
import { getVehicleLiquidationFactor } from '../../modules/icrabot/config/ai-valuation-prompt.config';
import { CalcPreviewService } from '../../modules/calc-preview/calc-preview.service';
import { validateTariffYear } from '../../modules/calc-preview/contracts/providers/tariff-provider/semantic';
import { turkeyMonthStart, turkeyMonthStartOf } from '../turkey-calendar';

/**
 * Yıl dönümü: 01.01.2027 00:05 TSİ (UTC'de hâlâ 31.12.2026 21:05). Çalışma zamanında yıl, ay ya da gün belirleyen yollar Türkiye
 * takvimindedir; süreç saati UTC olsa da sonuç değişmez (TZ=UTC ile de koşulur).
 */
const EDGE = new Date('2026-12-31T21:05:00.000Z');
const JANUARY = new Date('2026-12-31T21:00:00.000Z');
const FEBRUARY = new Date('2027-01-31T21:00:00.000Z');

describe('yıl dönümünde Türkiye takvimi', () => {
  beforeEach(() => jest.useFakeTimers({ now: EDGE, doNotFake: ['nextTick', 'setImmediate'] }));
  afterEach(() => jest.useRealTimers());

  it('ayın ilk anı Türkiye saatiyledir; 13. ay sonraki yılın ocağıdır', () => {
    expect(turkeyMonthStart()).toEqual(JANUARY);
    expect(turkeyMonthStartOf(2026, 13)).toEqual(JANUARY);
    expect(turkeyMonthStart(new Date(EDGE.getTime() - 6 * 60_000))).toEqual(new Date('2026-11-30T21:00:00.000Z'));
  });

  it('takvim ekranı ay verilmezse Ocak 2027 etkinliklerini ister; ay sınırları yarı açık aralıktır', async () => {
    const getEvents = jest.fn();
    await new (CalendarController as any)({ getEvents }).getEvents('t-1', undefined, undefined);
    expect(getEvents.mock.calls[0].slice(0, 3)).toEqual(['t-1', 2027, 1]);

    const findMany = jest.fn().mockResolvedValue([]);
    await new (CalendarService as any)({ calendarEvent: { findMany } }).getEvents('t-1', 2027, 1);
    expect(findMany.mock.calls[0][0].where.date).toEqual({ gte: JANUARY, lt: FEBRUARY });
  });

  it.each(['month', 'year'])('tahsilat özetinde "%s" dönemi 01.01.2027 00:00 TSİ\'de başlar', async (period) => {
    const aggregate = jest.fn().mockResolvedValue({ _sum: { amount: null }, _count: { id: 0 } });
    const collection = { aggregate, groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) };
    await new (ReportService as any)({ collection }).getCollectionSummary('t-1', period, 'TRY');
    expect(aggregate.mock.calls[0][0].where.date).toEqual({ gte: JANUARY });
  });

  it('tebrikler Türkiye gününe göredir: 01.01 doğumlu bulunur, 31.12 doğumlu bulunmaz; özel gün 1 Ocak', async () => {
    const people = [{ id: 'ocak', birthDate: new Date('1980-01-01T00:00:00.000Z') }, { id: 'aralik', birthDate: new Date('1980-12-31T00:00:00.000Z') }];
    const specialDay = { findMany: jest.fn().mockResolvedValue([]) };
    const result = await new (GreetingService as any)({ client: { findMany: jest.fn().mockResolvedValue(people) }, specialDay }).findTodayGreetings('t-1');
    expect(result.birthdays.map((person: { id: string }) => person.id)).toEqual(['ocak']);
    expect(specialDay.findMany.mock.calls[0][0].where).toMatchObject({ month: 1, day: 1 });
  });

  it('yedek kurun günü Türkiye günüdür', () => {
    expect(new (ExchangeRateService as any)().getRate('USD')).toMatchObject({ date: '2027-01-01', source: 'FALLBACK' });
  });

  it('hesap önizlemesi tarife yılını 2027 gösterir; 2028 tarifesi "fazla ileri" sayılmaz', () => {
    expect((CalcPreviewService.prototype as any).buildVersions.call({})).toMatchObject({ tariffYear: 2027, tariffVersion: '2027.1' });
    expect(validateTariffYear({ tariffYear: 2028 } as never)).toBeNull();
    expect(validateTariffYear({ tariffYear: 2029 } as never)).toMatchObject({ rule: 'FUTURE_TARIFF' });
  });

  it('araç yaşı içinde bulunulan Türkiye yılıyla hesaplanır (2021 model 6 yaşında)', () => {
    expect(getVehicleLiquidationFactor('Fiat', 2021)).toBe(0.7);
  });
});
