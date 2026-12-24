import { expect, it, vi } from 'vitest';
import { getLinkedTask, getWorkManagement } from '../work-distribution-api';
import { api } from '../api';

vi.mock('../api', () => ({ api: { get: vi.fn() } }));

const empty = {
  success: true,
  data: { openTasks: 0, unassignedTasks: 0, overdueTasks: 0, awaitingReview: 0,
    byPool: [], byPerson: [], tasks: [], withoutApprover: null },
  meta: { taskScope: 'VISIBLE', asOf: '2026-12-21T12:00:00Z' },
};
const respond = (data: unknown) => vi.mocked(api.get).mockResolvedValueOnce({ data } as Awaited<ReturnType<typeof api.get>>);

it('uygulama içi özette doğrulanmış sıfır ile görünmeyen onay verisini ayırır', async () => {
  respond(empty);
  await expect(getWorkManagement()).resolves.toEqual(empty);
  expect(api.get).toHaveBeenCalledWith('/reports/work-management');
});

it('motor durumu yalnız sunucu gönderdiyse taşınır; bozuk durum kabul edilmez', async () => {
  const escalationEngine = { enabled: true, lastRunAt: null, lastRunFailed: false };
  respond({ ...empty, data: { ...empty.data, escalationEngine } });
  expect((await getWorkManagement()).data.escalationEngine).toEqual(escalationEngine);
  respond(empty);
  expect((await getWorkManagement()).data).not.toHaveProperty('escalationEngine');
  respond({ ...empty, data: { ...empty.data, escalationEngine: { enabled: 'evet' } } });
  await expect(getWorkManagement()).rejects.toThrow();
});

it('havuz kapsamı dışındaki kullanıcı için null ile doğrulanmış boş dizi ayrıdır', async () => {
  respond({ ...empty, data: { ...empty.data, byPool: null } });
  expect((await getWorkManagement()).data.byPool).toBeNull();
  respond(empty);
  expect((await getWorkManagement()).data.byPool).toEqual([]);
});

it.each(['OWN', 'OWN_AND_INBOX'])('yetkili onay kapsamı %s taşınır, gereksiz alanlar atılır', async scope => {
  const request = { id: 'r1', actionCode: 'CHANGE_STATUS', createdAt: empty.meta.asOf };
  respond({ ...empty, data: { ...empty.data,
    withoutApprover: { scope, count: 1, requests: [{ ...request, privateValue: 'secret' }] },
  } });
  expect((await getWorkManagement()).data.withoutApprover).toEqual({ scope, count: 1, requests: [request] });
});

it.each([undefined, 'OFFICE'])('talep kapsamını doğrulamadan sayıyı göstermez (%s)', async scope => {
  respond({ ...empty, data: { ...empty.data, withoutApprover: { scope, count: 0, requests: [] } } });
  await expect(getWorkManagement()).rejects.toThrow();
});

it('ölçülmemiş değeri sıfır gibi sunmaz', async () => {
  respond({ ...empty, data: { ...empty.data, overdueTasks: null } });
  await expect(getWorkManagement()).rejects.toThrow();
});

it.each(['https://invalid.example/tasks?taskId=t', '/tasks?taskId=another'])('hedefle uyuşmayan bağlantıyı reddeder', async taskUrl => {
  respond({ ...empty, data: { ...empty.data, tasks: [{ taskId: 't', taskUrl, unassigned: true, overdue: false,
    awaitingReview: false, reviewSubmittedAt: null, waitingMs: null }] } });
  await expect(getWorkManagement()).rejects.toThrow();
});

it('görev kimliği nokta dizini olamaz, hedef görünümlü yanlış bağlantıyı reddeder', async () => {
  respond({ ...empty, data: { ...empty.data, tasks: [{ taskId: '..', taskUrl: '/tasks?taskId=..', unassigned: true,
    overdue: false, awaitingReview: false, reviewSubmittedAt: null, waitingMs: null }] } });
  await expect(getWorkManagement()).rejects.toThrow();
});

it('havuz dağılımını ve sıfır onaycı eksiğini kayıpsız okur, fazla alanları taşımaz', async () => {
  const pool = { poolId: 'p1', displayName: 'Takip', openTasks: 2, overdueTasks: 0, awaitingReview: 0 };
  const withoutApprover = { scope: 'OWN', count: 0, requests: [] };
  respond({ ...empty, data: { ...empty.data, openTasks: 2, byPool: [{ ...pool, privateValue: 'secret' }], withoutApprover } });
  const { data } = await getWorkManagement();
  expect(data.byPool).toEqual([pool]);
  expect(data.withoutApprover).toEqual(withoutApprover);
});

it('tek görev doğrulamasında ilişkileri ve serbest açıklamayı web görünümüne geçirmez', async () => {
  const row = { tenantId: 'office', id: 't1', status: 'PENDING', title: 'Kontrol', priority: 'HIGH', dueDate: null, reviewStatus: null };
  respond({ ...row, description: 'özel', assignee: { email: 'secret' }, caseId: null, debtorId: null, clientId: null });
  const task = await getLinkedTask('t1', 'office');
  expect(task).toEqual({ status: 'PENDING', title: 'Kontrol', priority: 'HIGH', dueDate: null, reviewStatus: null });
});

it.each([{ caseId: 'c1', case: null }, { scopeRestricted: true }])('yetkisiz bağda başlık da nötr kalır %j', async fields => {
  respond({ tenantId: 'office', id: 't1', status: 'PENDING', title: 'Özel başlık', priority: 'HIGH', dueDate: null,
    reviewStatus: null, ...fields });
  expect((await getLinkedTask('t1', 'office')).title).toBe('Kapsamı sınırlı görev');
});

it('sayısı tutmayan veya bağlantısı geçersiz talepleri reddeder', async () => {
  for (const withoutApprover of [
    { scope: 'OWN', count: 1, requests: [] },
    { scope: 'OWN_AND_INBOX', count: 1, requests: [{ id: '../another', actionCode: 'CHANGE_STATUS', createdAt: empty.meta.asOf }] },
  ]) {
    respond({ ...empty, data: { ...empty.data, withoutApprover } });
    await expect(getWorkManagement()).rejects.toThrow();
  }
});
