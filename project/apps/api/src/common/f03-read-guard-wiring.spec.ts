// CaseController grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

import { CanActivate, ExecutionContext, ForbiddenException, RequestMethod, Type } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { CaseStatusController } from '../modules/case-status/case-status.controller';
import { CaseController } from '../modules/case/case.controller';
import { ClientIntakePromotionController } from '../modules/client-intake-promotion/client-intake-promotion.controller';
import { ClientController } from '../modules/client/client.controller';
import { ExpenseRequestController } from '../modules/expense-request/expense-request.controller';
import { F03ReadGuard } from './f03-read.guard';

/**
 * FINAL-R01 K-1 / K-2 / K-3 — kısıtlı profilde salt okunur ilişkilere yazan uçlar 403 F03_READ_ONLY döner.
 *
 * Bağ, dekoratör metadatasından okunur ve GERÇEK koruma her yazma işleyicisi için çalıştırılır; böylece bu beş
 * denetleyiciye korumasız yeni bir yazma ucu eklenirse test düşer. Asıl yazma sınırı veritabanı rolüdür; bu test yalnız
 * HTTP katmanını ölçer.
 */
type Handler = { name: string; method: string; verdict: string };

function writeHandlers(controller: Type<unknown>): Handler[] {
  const classGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler = controller.prototype[name];
    const verb = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
    if (verb === undefined || verb === RequestMethod.GET) return [];
    const guards = [...classGuards, ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? [])];
    const method = RequestMethod[verb as number];
    if (!guards.includes(F03ReadGuard)) return [{ name, method, verdict: 'KORUMASIZ' }];
    const context = { getHandler: () => handler, switchToHttp: () => ({ getRequest: () => ({ method }) }) } as unknown as ExecutionContext;
    try {
      (new F03ReadGuard() as CanActivate).canActivate(context);
      return [{ name, method, verdict: 'IZINLI' }];
    } catch (error) {
      const code = error instanceof ForbiddenException ? (error.getResponse() as { code?: string }).code : 'BEKLENMEYEN';
      return [{ name, method, verdict: String(code) }];
    }
  });
}
const names = (rows: Handler[], verdict: string) => rows.filter((row) => row.verdict === verdict).map((row) => row.name).sort();

describe('F03 kısıtlı profil — yazma uçlarının koruma bağı', () => {
  it.each([
    ['ExpenseRequestController', ExpenseRequestController, ['calculatePreview']],
    ['CaseController', CaseController, ['suggestCaseType']],
    ['CaseStatusController', CaseStatusController, []],
    ['ClientIntakePromotionController', ClientIntakePromotionController, []],
  ] as const)('%s: işaretli hesap uçları dışında her yazma ucu F03_READ_ONLY', (_label, controller, previews) => {
    const rows = writeHandlers(controller as Type<unknown>);
    expect(names(rows, 'KORUMASIZ')).toEqual([]);
    expect(names(rows, 'IZINLI')).toEqual([...previews]);
    expect(names(rows, 'F03_READ_ONLY').length).toBeGreaterThan(0);
    expect(rows).toHaveLength(names(rows, 'IZINLI').length + names(rows, 'F03_READ_ONLY').length);
  });

  it('ClientController: çalışma alanı gönderim / bağlantı / vekâlet dosyası uçları ve silme kapalı; müvekkil kartı yazımları açık kalır', () => {
    const rows = writeHandlers(ClientController as Type<unknown>);
    expect(names(rows, 'F03_READ_ONLY')).toEqual([
      'createAndDeliverIntakeLink', 'createIntakeLink', 'remove', 'sendDocumentRequest', 'sendPoaReminder', 'sendTemplateNotification', 'uploadPoaFile',
    ]);
    expect(names(rows, 'IZINLI')).toEqual([]);
    expect(names(rows, 'KORUMASIZ')).toEqual(['backfillContactFollowUp', 'create', 'update']);
  });
});
