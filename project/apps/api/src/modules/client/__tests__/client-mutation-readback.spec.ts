import { NotFoundException } from '@nestjs/common';
import { ClientService } from '../client.service';

const actor = { userId: 'actor', tenantId: 'office', role: 'ADMIN' };
const original = {
  id: 'client', tenantId: actor.tenantId, isActive: true, firstName: 'Test',
  phone: '555', email: 'test@example.invalid', contacts: [], version: 0,
  contactFollowUpStatus: null,
};

// The same relation may be unavailable both inside and outside a transaction.
// A rejected promise alone is insufficient: observe whether the write committed.
function harness(fault?: 'denied' | 'missing' | 'audit') {
  const events: string[] = [];
  const denied = new Error('permission denied for relation');
  const user = { findFirst: jest.fn(async () => ({ id: actor.userId })) };
  const after = { ...original, version: 1, phone: '777', bankAccounts: [] };
  const read = (location: string) => jest.fn(async ({ where, include, select }) => {
    if (select?.id) return { id: original.id };
    if (!include?.bankAccounts) return original;
    expect(where).toEqual({ id: original.id, tenantId: actor.tenantId });
    expect(include.portalUser.select).toEqual({ email: true, lastLoginAt: true, loginCount: true });
    events.push(location);
    if (fault === 'denied') throw denied;
    return fault === 'missing' ? null : { ...after };
  });
  const tx = {
    user,
    client: {
      create: jest.fn(async () => { events.push('write'); return original; }),
      updateMany: jest.fn(async () => { events.push('write'); return { count: 1 }; }),
      findFirst: read('tx-read'),
    },
  };
  const db = {
    user,
    client: { findFirst: read('outside-read'), update: jest.fn() },
    task: {
      findUnique: jest.fn(async () => { events.push('follow-up'); return null; }),
      create: jest.fn(),
    },
    async $transaction<T>(work: (t: typeof tx) => Promise<T>) {
      try {
        const current = {
          ...tx, task: db.task, client: { ...tx.client, update: db.client.update, findFirstOrThrow: jest.fn(async () => after) },
          $queryRaw: jest.fn(async () => [{ id: original.id }]),
        };
        const value = await work(current);
        events.push('commit');
        return value;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    },
  };
  const audit = { logInTransaction: jest.fn(async () => {
    if (fault === 'audit') throw denied;
    events.push('audit');
  }) };
  const service = new ClientService(db as any, audit as any, { isApproverEligible: async () => true } as any);
  return {
    db, events, after, denied,
    create: () => service.create(actor.tenantId, { type: 'PERSON', firstName: 'Test' }, actor),
    update: () => service.update(original.id, actor.tenantId, { expectedVersion: 0, phone: '777' }, actor),
  };
}

describe.each(['create', 'update'] as const)('ClientService.%s response', (operation) => {
  it.each(['denied', 'missing', 'audit'] as const)('rolls back before follow-up on %s', async fault => {
    const h = harness(fault);
    const result = h[operation]();
    if (fault === 'missing') await expect(result).rejects.toBeInstanceOf(NotFoundException);
    else await expect(result).rejects.toBe(h.denied);
    expect(h.events).toContain('write');
    expect(h.events.at(-1)).toBe('rollback');
    expect(h.events).not.toContain('commit');
    expect(h.events).not.toContain('outside-read');
    expect(h.db.task.findUnique).not.toHaveBeenCalled();
  });
  it('materializes the response before commit and defers operational work', async () => {
    const h = harness();
    expect(await h[operation]()).toMatchObject({ id: original.id, bankAccounts: [] });
    expect(h.events).toEqual(['write', expect.any(String), expect.any(String), 'commit', 'follow-up', 'commit']);
    expect(h.events).toEqual(expect.arrayContaining(['tx-read', 'audit']));
    expect(h.events).not.toContain('outside-read');
  });
});

it('uses persisted contacts for a partial update, without creating a spurious task', async () => {
  const h = harness();
  await h.update();
  expect(h.db.task.create).not.toHaveBeenCalled();
});

it.each([2, 3])('does not pair an older payload with a concurrent version (%i)', async version => {
  const h = harness();
  h.after.email = '';
  h.db.client.update.mockResolvedValue({
    ...h.after, version, contactFollowUpStatus: 'ACTIVE', firstName: 'unrelated',
  });
  const result = await h.update();
  expect(h.db.task.create).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    firstName: 'Test', version: version === 2 ? 2 : 1,
    contactFollowUpStatus: version === 2 ? 'ACTIVE' : null,
  });
});
