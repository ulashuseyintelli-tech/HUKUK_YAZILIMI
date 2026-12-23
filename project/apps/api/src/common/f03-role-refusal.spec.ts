/**
 * Kısıtlı profilde veritabanı rolünün reddi (PostgreSQL 42501) sunucu hatası (500) değil, açık 403 olur (Y-10).
 *
 * Çeviri gerçek genel süzgeçte (`AllExceptionsFilter`) ölçülür. Hata metinleri Prisma 5.22 + PostgreSQL 16'da ölçülen
 * biçimdir; reddin gerçekten veritabanından geldiği `f03-restricted-role` HTTP testinde ölçülür.
 */
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

import { ArgumentsHost, ForbiddenException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorLogService } from '../modules/error-log/error-log.service';
import { AllExceptionsFilter } from '../modules/error-log/filters/all-exceptions.filter';
import { ErrorFloodGuard } from '../modules/error-log/internal/error-flood-guard';
import * as policy from './f03-boundary';

const REFUSED = {
  code: 'F03_ROLE_DENIED',
  message: 'Bu profilde bu işlem kapalı: sınırlı kurulumun veritabanı yetkisi bu kayıtları kapsamıyor. Gerekiyorsa sistem yöneticinize başvurun.',
};
const SERVER_ERROR = { statusCode: 500, message: 'Internal server error' };

const modelQuery = (code: string, message: string) => new Prisma.PrismaClientUnknownRequestError(
  `\nInvalid \`prisma.task.create()\` invocation:\n\n\nError occurred during query execution:\n`
  + `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${code}", `
  + `message: "${message}", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
  { clientVersion: '5.22.0' },
);
const rawQuery = (code: string, message: string) => new Prisma.PrismaClientKnownRequestError(
  `Invalid \`prisma.$queryRaw()\` invocation: Raw query failed. Code: \`${code}\`. Message: \`${message}\``,
  { code: 'P2010', clientVersion: '5.22.0', meta: { code, message } },
);

describe('F03 kısıtlı profil — veritabanı rolünün reddi', () => {
  const log = jest.fn();
  let warn: jest.SpyInstance;

  function respond(error: unknown, url = '/api/tasks') {
    const res = { headersSent: false, status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ method: 'POST', url }) }) };
    new AllExceptionsFilter({ log } as unknown as ErrorLogService, new ErrorFloodGuard()).catch(error, host as unknown as ArgumentsHost);
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
  }

  beforeEach(() => {
    log.mockReset().mockResolvedValue(undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { Object.assign(policy, { limited: true }); jest.restoreAllMocks(); });

  it.each([
    ['model sorgusu', modelQuery('42501', 'permission denied for table Case')],
    ['model sorgusu, Türkçe sunucu iletisi', modelQuery('42501', 'Case tablosuna erişim engellendi')],
    ['ham sorgu', rawQuery('42501', 'ERROR: permission denied for table Case')],
  ])('%s: açık 403; yanıtta tablo adı yok, hata kaydı açılmaz', (_name, error) => {
    expect(respond(error)).toEqual({ status: 403, body: REFUSED });
    expect(log).not.toHaveBeenCalled();
  });

  it('hangi nesnenin reddedildiği yalnız sunucu günlüğüne yazılır; adresteki kişisel veri maskelenir', () => {
    respond(modelQuery('42501', 'permission denied for table Case'), '/api/clients?q=10000000146');
    const line = warn.mock.calls.flat().join('\n');
    expect(line).toContain('permission denied for table Case');
    expect(line).toContain('POST /api/clients');
    expect(line).not.toContain('10000000146');
  });

  it.each([
    ['başka bir veritabanı hatası (model)', modelQuery('57014', 'canceling statement due to statement timeout')],
    ['başka bir veritabanı hatası (ham)', rawQuery('40001', 'ERROR: could not serialize access')],
    ['kullanıcı verisinde geçen 42501', modelQuery('22P02', 'invalid input: \\"PostgresError { code: \\"42501\\", \\"')],
    ['veritabanı dışı hata', new TypeError('PostgresError { code: "42501", message: "x"')],
  ])('%s: 500 kalır ve hata kaydına düşer', (_name, error) => {
    expect(respond(error)).toEqual({ status: 500, body: SERVER_ERROR });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('uygulamanın kendi reddi aynen geçer', () => {
    const own = { code: 'F03_READ_ONLY', message: 'Bu profilde bu bölüm yalnızca okunabilir.' };
    expect(respond(new ForbiddenException(own))).toEqual({ status: 403, body: own });
  });

  it('profil kapalıyken yetki reddi gizlenmez: 500 kalır ve hata kaydına düşer', () => {
    Object.assign(policy, { limited: false });
    expect(respond(modelQuery('42501', 'permission denied for table Case'))).toEqual({ status: 500, body: SERVER_ERROR });
    expect(respond(rawQuery('42501', 'ERROR: permission denied for table Case'))).toEqual({ status: 500, body: SERVER_ERROR });
    expect(log).toHaveBeenCalledTimes(2);
  });
});
