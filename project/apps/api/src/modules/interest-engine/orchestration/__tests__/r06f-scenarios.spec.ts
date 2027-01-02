/** R06 faiz MOTOR — on durum, elle hesaplanmış beklentiyle (birim). Aynı tablo PostgreSQL'de de koşar. */
import { balance, day } from './r06f-balance.fixture';
import { R06F_SCENARIOS } from './r06f-scenarios.fixture';
import { expectScenario } from './r06f-scenarios.assert';

describe('R06f on durum — bellekte', () => {
  it.each(R06F_SCENARIOS.map((s) => [s.name, s] as const))('%s', async (_name, s) => {
    expectScenario(await balance({ items: s.items, payments: s.payments, rates: s.rates, caseRow: { caseDate: day(s.caseDate ?? '2025-01-01') } }, s.asOf), s);
  });
});
