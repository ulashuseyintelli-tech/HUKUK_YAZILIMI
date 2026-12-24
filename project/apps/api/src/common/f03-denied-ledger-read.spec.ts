import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as policy from './f03-boundary';
import { explainDeniedLedgerRead } from './f03-denied-ledger-read';

jest.mock('./f03-boundary', () => ({ limited: true }));

// Metin biçimi Prisma 5.22 + PostgreSQL 16'da ölçüldü; gerçek ret debtor-ledger-f03-denied-read HTTP testindedir.
const refusal = (table: string, code = '42501', text = `permission denied for table ${table}`) =>
  new Prisma.PrismaClientUnknownRequestError(
    `\nInvalid \`prisma.ledgerAllocation.findMany()\` invocation:\n\n\nError occurred during query execution:\n` +
      `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${code}", ` +
      `message: "${text}", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
    { clientVersion: '5.22.0' },
  );
const caught = (error: unknown) => explainDeniedLedgerRead(Promise.reject(error)).catch((e: unknown) => e);

describe('F03 kısıtlı profil: mahsup defteri okuma reddi', () => {
  it('okuma başarılıysa sonucu değiştirmez', async () => {
    const value = { satir: 1 };
    await expect(explainDeniedLedgerRead(Promise.resolve(value))).resolves.toBe(value);
  });

  it.each([
    ['İngilizce', 'permission denied for table LedgerAllocation'],
    ['Türkçe', 'LedgerAllocation tablosuna erişim engellendi'],
  ])('veritabanı yetki reddini açık 403 koduna çevirir (%s sunucu iletisi)', async (_dil, text) => {
    const error = await caught(refusal('LedgerAllocation', '42501', text));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toEqual({
      code: 'F03_READ_ONLY',
      message: 'Bu profilde mahsup defteri okumaya kapalı. Kalem bazlı borç ve borçlu sorumluluğu gösterilemez.',
    });
  });

  it.each([
    ['başka tablonun reddi', refusal('CollectionAllocation')],
    ['adı defterle başlayan başka tablo', refusal('LedgerAllocationArchive')],
    ['aynı tabloda başka veritabanı hatası', refusal('LedgerAllocation', '57014', 'canceling statement on LedgerAllocation')],
    ['veritabanı dışı hata', new TypeError('code: "42501", message: "LedgerAllocation"')],
    ['uygulamanın kendi reddi', new ForbiddenException({ code: 'CASE_VIEW_DENIED' })],
  ])('%s aynen yükselir', async (_ad, error) => {
    expect(await caught(error)).toBe(error);
  });

  it('tam profilde yetki reddini gizlemez', async () => {
    const original = policy.limited;
    try {
      Object.assign(policy, { limited: false });
      const error = refusal('LedgerAllocation');
      expect(await caught(error)).toBe(error);
    } finally {
      Object.assign(policy, { limited: original });
    }
  });
});
