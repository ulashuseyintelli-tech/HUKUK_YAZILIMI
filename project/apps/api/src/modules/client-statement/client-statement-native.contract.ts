import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { ClientStatementRenderV1 } from './client-statement-render.contract';

/** Canonical JSON, so PostgreSQL jsonb property ordering cannot change a document identity. */
/** Dönemde müvekkile ait hareket, devir ya da gösterilebilecek faiz yok: hiçbir para birimi belgesi üretilemez. */
export const E2_EMPTY_PERIOD = 'E2_EMPTY_PERIOD';
const EMPTY_PERIOD = 'Bu dönem için bu müvekkile ait hareket ya da devir yok; para birimi başına ekstre üretilemez.';
export const EMPTY_PERIOD_REFUSAL = { code: E2_EMPTY_PERIOD, message: EMPTY_PERIOD };
export const EMPTY_RENEWAL_REFUSAL = { code: E2_EMPTY_PERIOD, message: `${EMPTY_PERIOD} Eski ekstre değişmedi; müvekkilin muhasebe ekranındaki "Para birimi başına ekstreler" bölümünden gerekçe yazarak geçersiz kılın.` };
/** Caller: ClientStatementNativeService.generate() / ensureMonthly(), ClientStatementNativeMonthlyService.process(). */
export const isEmptyPeriodRefusal = (error: unknown): boolean => (error as { response?: { code?: unknown } } | null)?.response?.code === E2_EMPTY_PERIOD;

export function nativeStatementHash(value: unknown): string {
  const canonical = (v: any): any => v instanceof Date ? v.toISOString() : Array.isArray(v)
    ? v.map(canonical) : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function nativeStatementMembership(documents: readonly { currency: string; renderHash: string }[]): string {
  return nativeStatementHash([...documents].map(d => ({ currency: d.currency, renderHash: d.renderHash }))
    .sort((a, b) => a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0));
}

/** Dates are serialized in immutable JSON and hydrated only for the existing PDF/token contract. */
export function hydrateNativeRender(value: Prisma.JsonValue): ClientStatementRenderV1 {
  const render = value as unknown as ClientStatementRenderV1;
  return { ...render, periodStart: new Date(render.periodStart), periodEnd: new Date(render.periodEnd),
    lines: render.lines.map(line => ({ ...line, lineDate: new Date(line.lineDate) })) };
}

/** Shared with legacy delivery claims; changing set/recipient/currency does not create a second monthly send. */
export const nativeMonthlyLockKey = (tenantId: string, clientId: string, periodKey: string) =>
  `client-statement-monthly-period|${tenantId}|${clientId}|${periodKey}`;

export const nativeMonthlyDedupeKey = (tenantId: string, clientId: string, periodKey: string) =>
  `STATEMENT_MONTHLY_NATIVE:${tenantId}:${clientId}:${periodKey}`;
