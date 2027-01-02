import { CalendarService } from './calendar.service';

/** Yaklaşan etkinlikler bugünü de içerir: günüyle kayıtlı duruşma (UTC gece yarısı) gün bitene kadar listede kalır. */
describe('Yaklaşan etkinlikler', () => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ['öğlen', '2026-12-31T09:00:00.000Z'],
    ['gün bitmeden', '2026-12-31T20:59:00.000Z'],
    ['gece yarısından sonra', '2026-12-30T21:30:00.000Z'],
  ])('bugünkü duruşma listededir, dünkü değildir (%s)', async (_name, now) => {
    jest.useFakeTimers({ now: new Date(now) });
    const findMany = jest.fn().mockResolvedValue([]);
    await new CalendarService({ calendarEvent: { findMany } } as never).getUpcomingEvents('t');
    const { gte } = findMany.mock.calls[0][0].where.date;
    expect(new Date('2026-12-31T00:00:00.000Z') >= gte).toBe(true);
    expect(new Date('2026-12-30T20:59:00.000Z') >= gte).toBe(false);
  });
});
