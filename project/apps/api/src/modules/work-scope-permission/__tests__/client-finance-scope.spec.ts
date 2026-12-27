import { ForbiddenException } from '@nestjs/common';
import { expireUnreviewedStaffAllowsInTx } from '../../person-availability/revoke-person-access';
import {
  assertClientFinanceVisible, CLIENT_FINANCE_SCOPE_DENIED, CLIENT_FINANCE_TEST_SWITCH, clientFinanceKey, clientIdOfFinanceKey, financeClientIds,
  isClientFinanceHidden, isClientFinanceScopeEnabled,
} from '../client-finance-scope';
import { FREE_TEXT_NOTIFICATION_TYPES, isFinanceNotification, isNotificationTextVisible, NON_FINANCE_NOTIFICATION_TYPES } from '../notification-finance-scope';
import { WORK_SCOPE_KEYS } from '../work-scope-permission.constants';

/** Owner kararı 27.12.2026, soru 17 (B) — ortak kuralın kendisi; uçlardaki etkisi `client-finance-scope.http.db-gated...` testindedir. */
describe('müvekkil mali görme izni — ortak kural', () => {
  const saved = process.env[CLIENT_FINANCE_TEST_SWITCH];
  beforeEach(() => { delete process.env[CLIENT_FINANCE_TEST_SWITCH]; });
  afterAll(() => { process.env[CLIENT_FINANCE_TEST_SWITCH] = saved; });
  const grants = (...rows: Array<[string, 'ALLOW' | 'DENY']>) => {
    const findMany = jest.fn().mockResolvedValue(rows.map(([permissionKey, effect]) => ({ permissionKey, effect })));
    return { db: { permissionGrant: { findMany } } as never, findMany };
  };

  it('kapatma anahtarı yalnız otomatik testte geçerlidir', () => {
    for (const NODE_ENV of ['production', 'development', undefined]) expect(isClientFinanceScopeEnabled({ NODE_ENV, [CLIENT_FINANCE_TEST_SWITCH]: 'off' } as never)).toBe(true);
    expect(isClientFinanceScopeEnabled({ NODE_ENV: 'test' } as never)).toBe(true);
    expect(isClientFinanceScopeEnabled({ NODE_ENV: 'test', [CLIENT_FINANCE_TEST_SWITCH]: 'off' } as never)).toBe(false);
  });

  it('anahtar yalnız düzgün müvekkil kimliğiyle çözülür', () => {
    expect(clientIdOfFinanceKey(clientFinanceKey('c1'))).toBe('c1');
    for (const key of [clientFinanceKey(''), clientFinanceKey('*'), clientFinanceKey('a b'), clientFinanceKey('x'.repeat(65)), 'office.expenses.view_all', null, 7]) {
      expect(clientIdOfFinanceKey(key)).toBeNull();
    }
  });

  it('yalnız açık izin geçer; açık ret üstündür; aktör ya da veritabanı yoksa kapalıdır', async () => {
    const { db, findMany } = grants([clientFinanceKey('a'), 'ALLOW'], [clientFinanceKey('b'), 'ALLOW'], [clientFinanceKey('b'), 'DENY'], [clientFinanceKey('*'), 'ALLOW']);
    const now = new Date('2026-12-27T00:00:00Z');
    expect(await financeClientIds(db, 't1', 'u1', now)).toEqual(['a']);
    expect(findMany.mock.calls[0][0].where).toMatchObject({ tenantId: 't1', subjectUserId: 'u1', scope: 'GLOBAL', validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }] });
    for (const [client, tenant, user] of [[undefined, 't1', 'u1'], [db, '', 'u1'], [db, 't1', undefined]] as const) expect(await financeClientIds(client, tenant, user)).toEqual([]);
  });

  it('ilgili müvekkillerden biri eksikse ya da bilinmiyorsa kapalıdır; ret müvekkil ve tutar taşımaz', async () => {
    const { db } = grants([clientFinanceKey('a'), 'ALLOW']);
    expect(await isClientFinanceHidden(db, 't1', 'u1', { clientIds: ['a'] })).toBe(false);
    for (const clientIds of [['a', 'b'], ['a', null], [undefined]]) expect(await isClientFinanceHidden(db, 't1', 'u1', { clientIds })).toBe(true);
    const error = await assertClientFinanceVisible(db, 't1', 'u1', { clientIds: ['b'] }).catch((e) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse()).toEqual(CLIENT_FINANCE_SCOPE_DENIED);
  });

  it('bildirim: listede olmayan (yeni) tür mali sayılır; serbest metin izinsiz müvekkilde gizlenir', () => {
    expect(isFinanceNotification('YENI_TUR')).toBe(true);
    expect(isFinanceNotification(...NON_FINANCE_NOTIFICATION_TYPES, ...FREE_TEXT_NOTIFICATION_TYPES)).toBe(false);
    expect(isNotificationTextVisible(['a'], { type: 'DIGER', clientId: 'b' })).toBe(false);
    expect(isNotificationTextVisible(['a'], { type: 'DIGER', clientId: 'a' })).toBe(true);
    expect(isNotificationTextVisible([], { type: 'TEBRIK', clientId: 'b' })).toBe(true);
  });

  it('hesap kapatılınca / yeniden açılınca izin incelenmiş sayılmaz: sona erdirme süzgeci onu dışarıda bırakmaz', async () => {
    expect((WORK_SCOPE_KEYS as readonly string[]).some((key) => clientIdOfFinanceKey(key))).toBe(false);
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    await expireUnreviewedStaffAllowsInTx({ permissionGrant: { updateMany } } as never, 't1', 'u1', { userId: 'y', role: 'ADMIN', requestId: 'r' }, 'STAFF_DEACTIVATED', { logInTransaction: jest.fn() } as never);
    const kept = updateMany.mock.calls[0][0].where.NOT.flatMap((rule: { permissionKey: { in: string[] } }) => rule.permissionKey.in);
    expect(kept.some((key: string) => clientIdOfFinanceKey(key))).toBe(false);
  });
});
