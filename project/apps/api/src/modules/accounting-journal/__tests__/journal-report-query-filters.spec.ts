import { BadRequestException } from '@nestjs/common';
import { fakeFinanceGrants } from '../../../../test/finance-access';
import { AccountingJournalCutoverReadinessController } from '../accounting-journal-cutover-readiness.controller';
import { AccountingJournalFinancialStatementController } from '../accounting-journal-financial-statement.controller';
import { AccountingJournalTrialBalanceController } from '../accounting-journal-trial-balance.controller';

/** Taklit büro: tek müvekkil client-1, dosyaların tek müvekkili de odur. Mali izin süzgeci, izinli müvekkiller arasında onu arar. */
const financeDb = {
  permissionGrant: fakeFinanceGrants({ tenantId: 'tenant-auth', views: { 'admin-1': ['client-1'] } }),
  $queryRaw: jest.fn().mockResolvedValue([]), // bağı silinmiş pay yok
  case: { count: jest.fn(async ({ where }: { where: object }) => (JSON.stringify(where).includes('"every"') && !JSON.stringify(where).includes('"client-1"') ? 0 : 1)) },
  client: { count: jest.fn(async ({ where }: { where: { id: { notIn: string[] } } }) => (where.id.notIn.includes('client-1') ? 0 : 1)) },
};

/**
 * FINAL-R04: mizan `from` / `to` gibi tanımadığı süzgeç adını sessizce yok sayıyor, süzülmemiş toplamı 200 ile dönüyordu;
 * red metinleri İngilizceydi. Aynı süzgeç kodu geçiş hazırlığı ucunda da vardı.
 */
const service = () => ({ getTrialBalance: jest.fn().mockResolvedValue({ ok: true }), getCutoverReadiness: jest.fn().mockResolvedValue({ rows: [] }) });
const uclar = {
  mizan: (s: any, query: object) => new AccountingJournalTrialBalanceController(s, undefined, financeDb as any).getTrialBalance('tenant-auth', query, 'admin-1'),
  'geçiş hazırlığı': (s: any, query: object) => new AccountingJournalCutoverReadinessController(s, undefined, financeDb as any).getCutoverReadiness('tenant-auth', query, 'admin-1'),
};
async function red(uc: keyof typeof uclar, query: object): Promise<string> {
  const s = service();
  const error = await uclar[uc](s, query).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(BadRequestException);
  expect(s.getTrialBalance).not.toHaveBeenCalled();
  expect(s.getCutoverReadiness).not.toHaveBeenCalled();
  return (error as BadRequestException).message;
}

describe.each(Object.keys(uclar) as (keyof typeof uclar)[])('%s süzgeçleri', (uc) => {
  it.each(['from', 'to', 'bilinmeyen', 'caseID', '__proto__', 'constructor'])('tanınmayan süzgeç adı (%s) 400 alır; kabul edilen adlar yazılır', async (ad) => {
    const message = await red(uc, Object.fromEntries([[ad, '2026-01-01']]));
    expect(message).toContain(`Tanınmayan süzgeç: ${ad}`);
    expect(message).toContain('postedFrom, postedTo');
  });

  it('red metinleri Türkçedir', async () => {
    expect(await red(uc, { postedFrom: 'dün' })).toBe('postedFrom geçerli bir tarih olmalıdır (ör. 2026-06-30).');
    expect(await red(uc, { currency: ' ' })).toBe('currency boş bırakılamaz.');
    expect(await red(uc, { caseId: ['a', 'b'] })).toBe('caseId yalnız bir kez verilebilir.');
  });
});

describe('mizan süzgeçleri', () => {
  it('geçersiz seçenek Türkçe reddedilir', async () => {
    expect(await red('mizan', { accountCode: 'X' })).toMatch(/^accountCode için geçerli değerler: CASH_CLEARING, /);
  });

  it('bugünkü çağıranlar değişmez: bilinen süzgeçler ve yok sayılan tenantId kabul edilir', async () => {
    const s = service();
    await uclar.mizan(s, { tenantId: 'baska', currency: 'TRY', postedFrom: '2026-06-01', postedTo: undefined });
    expect(s.getTrialBalance).toHaveBeenCalledWith({ tenantId: 'tenant-auth', currency: 'TRY', postedFrom: '2026-06-01T00:00:00.000Z' });
  });
});

describe('müvekkil mali tablosu süzgeçleri', () => {
  const zorunlu = { statementType: 'CLIENT_CASE_STATEMENT', from: '2026-06-01', to: '2026-06-30', dateBasis: 'postedAt', currency: 'TRY', caseId: 'c1', clientId: 'm1' };
  it('yanlış yazılan isteğe bağlı süzgeç 400 alır; tablo okunmaz', async () => {
    const projection = { getClientCaseStatement: jest.fn() };
    const uc = new AccountingJournalFinancialStatementController(projection as any);
    await expect(uc.getFinancialStatement('tenant-auth', { ...zorunlu, caseClientID: 'cc1' } as any)).rejects.toThrow('Tanınmayan süzgeç: caseClientID');
    expect(projection.getClientCaseStatement).not.toHaveBeenCalled();
  });
});
