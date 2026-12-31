import { createHash } from 'node:crypto';
import type { OwnerConfirmation, Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';

/**
 * Yetkili kişinin takvim onayı ve hukukçu incelemesi (owner talimatı 31.12.2026, S35-A ve S36; geçerli kararın tek okuma yeri). Onay, gösterilen
 * içeriğin özetine bağlıdır: içerik sonradan değişirse onay düşer. Kayıt yoksa, okunamıyorsa ya da kurulum kısıtlıysa "teyit yok" sayılır.
 */
export interface ReviewContent {
  title: string;
  /** Onayın üründe neyi değiştirdiği; ekranda aynen gösterilir. */
  effect: string;
  lines: ReadonlyArray<{ label: string; value: string }>;
  /** Doğrulanamayan ya da dikkat isteyen noktalar. */
  warnings: readonly string[];
  sources: readonly string[];
}

export type ConfirmationState = 'PENDING' | 'CONFIRMED' | 'REJECTED' | 'STALE';
type Db = Pick<Prisma.TransactionClient, 'ownerConfirmation'>;

export const contentHash = ({ title, effect, lines, warnings, sources }: ReviewContent): string =>
  createHash('sha256').update(JSON.stringify([title, effect, lines.map(({ label, value }) => [label, value]), warnings, sources])).digest('hex');

export function stateOf(last: Pick<OwnerConfirmation, 'contentHash' | 'decision'> | undefined, content: ReviewContent): ConfirmationState {
  if (!last) return 'PENDING';
  if (last.contentHash !== contentHash(content)) return 'STALE';
  return last.decision === 'CONFIRMED' ? 'CONFIRMED' : 'REJECTED';
}

/** Konuların son kararı. */
export async function lastDecisions(db: Db, tenantId: string, subjects?: readonly string[]): Promise<Map<string, OwnerConfirmation>> {
  if (limited || subjects?.length === 0) return new Map();
  const rows = await db.ownerConfirmation.findMany({
    where: { tenantId, ...(subjects && { subject: { in: [...subjects] } }) }, orderBy: [{ subject: 'asc' }, { sequence: 'desc' }], distinct: ['subject'],
  });
  return new Map(rows.map((row) => [row.subject, row]));
}

/**
 * Verilen konulardan, bugünkü içeriğiyle onaylı olanlar.
 *
 * <remarks>Çağrıldığı yerler: confirmedRegistryRows (adres yanıtı), LegalPeriodCalculationService.termFor (takvim notu), approvedOfficeHolidays (iş günü).</remarks>
 */
export async function confirmedSubjects(db: Db, tenantId: string, contents: ReadonlyMap<string, ReviewContent>): Promise<Set<string>> {
  const last = await lastDecisions(db, tenantId, [...contents.keys()]);
  return new Set([...contents].filter(([subject, content]) => stateOf(last.get(subject), content) === 'CONFIRMED').map(([subject]) => subject));
}
