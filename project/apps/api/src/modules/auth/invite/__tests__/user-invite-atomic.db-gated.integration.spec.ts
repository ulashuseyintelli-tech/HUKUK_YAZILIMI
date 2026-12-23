import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { AuditService } from '../../../audit/audit.service';
import { UserInviteService } from '../user-invite.service';
import { hashInviteToken } from '../user-invite-token.util';

const databaseUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !databaseUrl) throw new Error('Invite concurrency acceptance requires TEST_DATABASE_URL in CI.');
const describeDb = databaseUrl ? describe : describe.skip;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
const bounded = async (promise: Promise<void>) => {
  let timer: ReturnType<typeof setTimeout>;
  try { await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Barrier not reached')), 10_000); })]); }
  finally { clearTimeout(timer!); }
};

describeDb('UserInvite atomic consumption — independent pools and disposable PostgreSQL', () => {
  jest.setTimeout(60_000);
  let db: PrismaClient, other: PrismaClient;
  let tenantId: string, userId: string, inviteId: string, actor: { id: string; tenantId: string; role: string }, raw: string;
  let email: { send: jest.Mock };
  const config = { get: (key: string) => key === 'LOGIN_INVITE_PROVISIONING_ENABLED' ? 'true' : key === 'WEB_BASE_URL' ? 'https://isolated.example.test' : undefined };
  const service = (client: any = db, audit: any = new AuditService(client)) => new UserInviteService(client, audit, email as any, config as any);
  const snapshot = async (client: Prisma.TransactionClient = db) => JSON.parse(JSON.stringify({
    users: await client.user.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    invites: await client.userInvite.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    lawyers: await client.lawyer.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    staff: await client.staffMember.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    audit: await client.auditLog.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
  }));
  // Hold the account until the second connection is actually blocked, then commit the competing change.
  const whileAccountBlocked = async (
    accountId: string, write: () => Promise<unknown>, change: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ) => {
    let outcome!: Promise<PromiseSettledResult<unknown>[]>;
    const beforeRelease = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${accountId} FOR UPDATE`;
      outcome = Promise.allSettled([write()]);
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const waiting = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (waiting.length > 0) {
          await change(tx);
          return snapshot(tx);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }, { timeout: 10_000 });
    const [result] = await outcome;
    expect(beforeRelease).toBeDefined();
    expect(await snapshot()).toEqual(beforeRelease);
    expect(email.send).not.toHaveBeenCalled();
    return result;
  };

  const pausedAccept = () => {
    const reached = deferred(), release = deferred();
    const client = other.$extends({ query: { userInvite: { async findUnique({ args, query }) {
      const result = await query(args); reached.resolve(); await bounded(release.promise); return result;
    } } } });
    const result = service(client).accept(raw, 'isolated-password-A').then(value => ({ value, error: undefined as unknown }), error => ({ value: undefined, error }));
    return { reached, release, result };
  };
  const rejectAfter = async (mutation: () => Promise<unknown>) => {
    const pending = pausedAccept();
    try {
      await bounded(pending.reached.promise);
      await mutation();
      const before = await snapshot();
      pending.release.resolve();
      const result = await pending.result;
      expect(result.error).toBeInstanceOf(BadRequestException);
      expect(await snapshot()).toEqual(before);
    } finally { pending.release.resolve(); await pending.result; }
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    other = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await Promise.all([db.$connect(), other.$connect()]);
  });
  beforeEach(async () => {
    tenantId = 'test-invite-' + randomUUID(); raw = randomUUID();
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId, lifecycle: 'ACTIVE' } });
    const admin = await db.user.create({ data: { tenantId, email: 'admin@example.test', name: 'Admin', surname: 'Test', role: 'ADMIN' } });
    actor = { id: admin.id, tenantId, role: 'ADMIN' };
    userId = (await db.user.create({ data: { tenantId, email: 'pending@example.test', name: 'Pending', surname: 'Test', isActive: false, passwordHash: null } })).id;
    inviteId = (await db.userInvite.create({ data: { tenantId, userId, email: 'pending@example.test', tokenHash: hashInviteToken(raw), expiresAt: new Date(Date.now() + 3600_000), invitedById: actor.id } })).id;
    email = { send: jest.fn().mockResolvedValue({ success: true }) };
  });
  afterEach(async () => {
    await db.auditLog.deleteMany({ where: { tenantId } });
    await db.userInvite.deleteMany({ where: { tenantId } });
    await db.lawyer.deleteMany({ where: { tenantId } });
    await db.staffMember.deleteMany({ where: { tenantId } });
    await db.user.deleteMany({ where: { tenantId } });
    await db.tenant.deleteMany({ where: { id: tenantId } });
  });
  afterAll(async () => { await Promise.all([db?.$disconnect(), other?.$disconnect()]); });

  it('barrier: exactly one of two accept calls wins, with one password and one success audit', async () => {
    let arrived = 0; const release = deferred();
    const wrap = (client: PrismaClient) => client.$extends({ query: { userInvite: { async findUnique({ args, query }) {
      const result = await query(args); if (++arrived === 2) release.resolve(); await bounded(release.promise); return result;
    } } } });
    const results = await Promise.allSettled([service(wrap(db)).accept(raw, 'isolated-password-A'), service(wrap(other)).accept(raw, 'isolated-password-B')]);
    expect(arrived).toBe(2);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(BadRequestException);
    const account = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(account.isActive).toBe(true);
    const password = results[0].status === 'fulfilled' ? 'isolated-password-A' : 'isolated-password-B';
    expect(await bcrypt.compare(password, account.passwordHash!)).toBe(true);
    expect((await db.userInvite.findUniqueOrThrow({ where: { id: inviteId } })).consumedAt).not.toBeNull();
    const logs = await db.auditLog.findMany({ where: { tenantId, action: 'USER_INVITE_ACCEPTED' } });
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(raw);
    expect(JSON.stringify(logs)).not.toContain(account.passwordHash!);
  });

  it('revoke after accept read wins without stale activation or profile relinking', async () => {
    await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } });
    await rejectAfter(() => service().revoke(actor, inviteId));
    expect((await db.userInvite.findUniqueOrThrow({ where: { id: inviteId } })).revokedAt).not.toBeNull();
    expect(await db.lawyer.count({ where: { tenantId, userId } })).toBe(0);
  });

  it('resend after accept read invalidates old token; new token alone can activate', async () => {
    await rejectAfter(() => service().resend(actor, inviteId));
    expect(email.send).toHaveBeenCalledTimes(1);
    const newRaw = decodeURIComponent(email.send.mock.calls[0][0].text.match(/token=([^\s&]+)/)[1]);
    expect(newRaw).not.toBe(raw);
    await expect(service().accept(newRaw, 'isolated-new-password')).resolves.toMatchObject({ ok: true, userId });
    expect(await db.auditLog.count({ where: { tenantId, action: 'USER_INVITE_ACCEPTED' } })).toBe(1);
  });

  it.each(['lawyer', 'staff'] as const)('%s deactivation after accept read is not undone', async kind => {
    if (kind === 'lawyer') await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } });
    else await db.staffMember.create({ data: { tenantId, userId, firstName: 'Pending', lastName: 'Staff', staffType: 'DIGER' } });
    await rejectAfter(() => db.$transaction(async tx => {
      await tx.user.update({ where: { id: userId }, data: { isActive: false } });
      if (kind === 'lawyer') await tx.lawyer.updateMany({ where: { tenantId, userId }, data: { isActive: false } });
      else await tx.staffMember.updateMany({ where: { tenantId, userId }, data: { isActive: false } });
    }));
  });

  it('already inactive linked profile cannot be activated by a pending invite', async () => {
    await db.lawyer.create({ data: { tenantId, userId, name: 'Inactive', surname: 'Lawyer', isActive: false } });
    const before = await snapshot();
    await expect(service().accept(raw, 'isolated-password')).rejects.toBeInstanceOf(BadRequestException);
    expect(await snapshot()).toEqual(before);
  });

  it.each(['Lawyer', 'StaffMember'] as const)('%s deactivation and revoke lock the card before User, without a deadlock or partial unlink', async kind => {
    const card = kind === 'Lawyer'
      ? await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } })
      : await db.staffMember.create({ data: { tenantId, userId, firstName: 'Pending', lastName: 'Staff', staffType: 'SEKRETER' } });
    const profileHeld = deferred(), profileAttempted = deferred(), accountHeld = deferred(), proceed = deferred();
    // Same row lock order as LawyerService.delete and StaffService.remove. No HTTP/role-policy acceptance claim.
    const deactivation = db.$transaction(async tx => {
      if (kind === 'Lawyer') await tx.lawyer.update({ where: { id: card.id }, data: { isActive: false } });
      else await tx.staffMember.update({ where: { id: card.id }, data: { isActive: false } });
      profileHeld.resolve(); await bounded(proceed.promise);
      await tx.user.update({ where: { id: userId }, data: { isActive: false } });
    }).then(() => ({ ok: true, error: undefined as unknown }), error => ({ ok: false, error }));
    await bounded(profileHeld.promise);
    const wrapped = new Proxy(other, { get(target, key) {
      if (key === '$transaction') return (fn: any) => target.$transaction(async tx => {
        const user = new Proxy(tx.user, { get(delegate, property) {
          if (property === 'update') return async (args: any) => {
            const result = await delegate.update(args);
            accountHeld.resolve(); await bounded(proceed.promise); return result;
          };
          const value = Reflect.get(delegate, property); return typeof value === 'function' ? value.bind(delegate) : value;
        } });
        return fn(new Proxy(tx, { get(inner, property) {
          if (property === 'user') return user;
          if (property === '$queryRaw') return (...args: any[]) => {
            if (Array.isArray(args[0]) && args[0].join('').includes(`"${kind}"`)) profileAttempted.resolve();
            return (inner.$queryRaw as any)(...args);
          };
          const value = Reflect.get(inner, property); return typeof value === 'function' ? value.bind(inner) : value;
        } }));
      });
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const revoke = service(wrapped).revoke(actor, inviteId).then(value => ({ value, error: undefined as any }), error => ({ value: undefined, error }));
    let first: string | undefined;
    try {
      await bounded(Promise.race([profileAttempted.promise.then(() => { first = 'profile'; }), accountHeld.promise.then(() => { first = 'account'; })]));
    } finally { proceed.resolve(); }
    const [deactivated, revoked] = await Promise.all([deactivation, revoke]);
    const errorTag = (error: any) => /deadlock detected|40P01/i.test(String(error?.message ?? ''))
      ? 'POSTGRES_DEADLOCK' : error?.code ?? error?.constructor?.name ?? 'UNKNOWN';
    expect({
      first,
      deactivationStatus: deactivated.ok ? 'COMMITTED' : errorTag(deactivated.error),
      revokePrismaCode: revoked.error ? errorTag(revoked.error) : undefined,
      revokeHttpStatus: revoked.error?.status,
    }).toMatchObject({ first: 'profile', deactivationStatus: 'COMMITTED', revokeHttpStatus: 409 });
    const after = kind === 'Lawyer' ? await db.lawyer.findUniqueOrThrow({ where: { id: card.id } })
      : await db.staffMember.findUniqueOrThrow({ where: { id: card.id } });
    expect(after).toMatchObject({ isActive: false, userId });
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).isActive).toBe(false);
    expect((await db.userInvite.findUniqueOrThrow({ where: { id: inviteId } })).revokedAt).toBeNull();
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it('tenant suspension after accept read prevents account activation', async () => {
    await rejectAfter(() => db.tenant.update({ where: { id: tenantId }, data: { lifecycle: 'SUSPENDED' } }));
  });

  it('account identity change after accept read cannot be overwritten', async () => {
    await rejectAfter(() => db.user.update({ where: { id: userId }, data: { email: 'changed@example.test' } }));
  });

  it('audit failure rolls back password, activation, consumption and audit together', async () => {
    const audit = new AuditService(db as any);
    const original = audit.logInTransaction.bind(audit);
    jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx, input) => { await original(tx, input); throw new Error('isolated audit failure'); });
    const before = await snapshot();
    await expect(service(db, audit).accept(raw, 'isolated-password')).rejects.toThrow('isolated audit failure');
    expect(await snapshot()).toEqual(before);
  });

  it('consumed invite cannot revoke/unlink the activated account', async () => {
    const lawyer = await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } });
    await service().accept(raw, 'isolated-password');
    const before = await snapshot();
    await expect(service().revoke(actor, inviteId)).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual(before);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: lawyer.id } })).userId).toBe(userId);
  });

  it.each(['resend', 'revoke'] as const)('accept completes after %s read: stale mutation is rejected without delivery or unlink', async operation => {
    await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } });
    const reached = deferred(), release = deferred();
    const client = other.$extends({ query: { userInvite: { async findFirst({ args, query }) {
      const result = await query(args); reached.resolve(); await bounded(release.promise); return result;
    } } } });
    const result = service(client)[operation](actor, inviteId).then(() => undefined, error => error);
    try {
      await bounded(reached.promise);
      await service().accept(raw, 'isolated-password');
      const before = await snapshot();
      release.resolve();
      expect(await result).toMatchObject({ status: 409 });
      expect(await snapshot()).toEqual(before);
      expect(email.send).not.toHaveBeenCalled();
    } finally { release.resolve(); await result; }
  });

  it('repeated revoke cannot unlink a later pending-user adoption/profile link', async () => {
    await service().revoke(actor, inviteId);
    const lawyer = await db.lawyer.create({ data: { tenantId, userId, name: 'Reinvited', surname: 'Lawyer' } });
    const before = await snapshot();
    await expect(service().revoke(actor, inviteId)).resolves.toEqual({ inviteId, revoked: true });
    expect(await snapshot()).toEqual(before);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: lawyer.id } })).userId).toBe(userId);
  });

  it.each(['issue', 'adopt', 'resend', 'revoke'] as const)('%s rechecks admin access after an account lock wait', async operation => {
    if (operation === 'adopt') await db.userInvite.update({ where: { id: inviteId }, data: { revokedAt: new Date() } });
    const isIssue = operation === 'issue' || operation === 'adopt';
    const card = await db.lawyer.create({ data: { tenantId, userId: isIssue ? null : userId, name: 'Pending', surname: 'Lawyer' } });
    const invites = service(other);
    const result = await whileAccountBlocked(actor.id, () => isIssue
      ? invites.issue(actor, { lawyerId: card.id, email: operation === 'adopt' ? 'pending@example.test' : 'new@example.test' })
      : invites[operation](actor, inviteId),
    tx => tx.user.update({ where: { id: actor.id }, data: { isActive: false, tokenVersion: { increment: 1 } } }));
    expect(result).toMatchObject({ status: 'rejected', reason: { status: 403 } });
    expect(await db.user.findUniqueOrThrow({ where: { id: actor.id } })).toMatchObject({ isActive: false, tokenVersion: 1 });
  });

  it.each(['lawyer', 'staff'])('revoke cannot unlink a %s card added after the empty profile lock', async kind => {
    const result = await whileAccountBlocked(userId, () => service(other).revoke(actor, inviteId), async tx => {
      if (kind === 'lawyer') await tx.lawyer.create({ data: { tenantId, userId, name: 'New', surname: 'Link' } });
      else await tx.staffMember.create({ data: { tenantId, userId, firstName: 'New', lastName: 'Link', staffType: 'SEKRETER' } });
    });
    expect(result).toMatchObject({ status: 'rejected', reason: { status: 409 } });
  });

  it('W5: concurrent adoption of one revoked account by two card types links exactly one card', async () => {
    await service().revoke(actor, inviteId);
    const lawyer = await db.lawyer.create({ data: { tenantId, name: 'Pending', surname: 'Lawyer' } });
    const staff = await db.staffMember.create({ data: { tenantId, firstName: 'Pending', lastName: 'Staff', staffType: 'SEKRETER' } });
    const gate = deferred();
    let arrived = 0;
    const wrap = (client: PrismaClient) => client.$extends({ query: { userInvite: { async findMany({ args, query }) {
      const rows = await query(args);
      if (++arrived === 2) gate.resolve();
      await bounded(gate.promise);
      return rows;
    } } } });
    const results = await Promise.allSettled([
      service(wrap(db)).issue(actor, { email: 'pending@example.test', lawyerId: lawyer.id }),
      service(wrap(other)).issue(actor, { email: 'pending@example.test', staffMemberId: staff.id }),
    ]);
    expect(arrived).toBe(2);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const linkedLawyer = await db.lawyer.count({ where: { tenantId, userId } });
    const linkedStaff = await db.staffMember.count({ where: { tenantId, userId } });
    expect(linkedLawyer + linkedStaff).toBe(1);
    expect(await db.userInvite.count({ where: { tenantId, userId, revokedAt: null } })).toBe(1);
    expect(await db.auditLog.count({ where: { tenantId, action: 'USER_INVITE_ISSUED' } })).toBe(1);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('Y-24: iptal edilmiş davet yeniden gönderilmez; aynı kartla açılan yeni davet hesabı ve kart bağını yeniden kurar', async () => {
    const lawyer = await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } });
    await service().revoke(actor, inviteId);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: lawyer.id } })).userId).toBeNull();
    const before = await snapshot();
    await expect(service().resend(actor, inviteId)).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual(before);
    expect(email.send).not.toHaveBeenCalled();
    await expect(service().issue(actor, { email: 'pending@example.test', lawyerId: lawyer.id })).resolves.toMatchObject({ userId, delivery: 'ACCEPTED' });
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: lawyer.id } })).userId).toBe(userId);
    expect(await db.userInvite.count({ where: { tenantId, userId, revokedAt: null } })).toBe(1);
    expect((await db.userInvite.findUniqueOrThrow({ where: { id: inviteId } })).revokedAt).not.toBeNull();
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ACCEPTED', () => Promise.resolve({ success: true })],
    ['REJECTED', () => Promise.resolve({ success: false, errorCode: 'EAUTH', deliveryOutcome: 'REJECTED' })],
    ['INDETERMINATE', () => Promise.resolve({ success: false, errorCode: 'ETIMEDOUT', deliveryOutcome: 'INDETERMINATE' })],
    ['INDETERMINATE', () => Promise.resolve({ success: false, errorCode: 'UNKNOWN' })],
    ['INDETERMINATE', () => Promise.reject(new Error('gonderim koptu: new@example.test'))],
  ] as const)('Y-31: issue ve resend yanıtı teslim sonucunu (%s) taşır; davet ve denetim satırı yazılır, gönderim yinelenmez %#', async (delivery, send) => {
    const written: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map(level => jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => { written.push(JSON.stringify(args)); }));
    try {
      email.send.mockImplementation(send);
      const card = await db.lawyer.create({ data: { tenantId, name: 'New', surname: 'Lawyer' } });
      const issued = await service().issue(actor, { email: 'new@example.test', lawyerId: card.id });
      expect(issued).toEqual({ inviteId: expect.any(String), userId: expect.any(String), email: 'ne***@example.test', expiresAt: expect.any(String), delivery });
      expect(await db.userInvite.findUniqueOrThrow({ where: { id: issued.inviteId } })).toMatchObject({ consumedAt: null, revokedAt: null });
      expect(await db.auditLog.count({ where: { tenantId, action: 'USER_INVITE_ISSUED' } })).toBe(1);
      expect(email.send).toHaveBeenCalledTimes(1);

      const resent = await service().resend(actor, issued.inviteId);
      expect(resent).toEqual({ inviteId: issued.inviteId, expiresAt: expect.any(String), delivery });
      expect(await db.auditLog.count({ where: { tenantId, action: 'USER_INVITE_RESENT' } })).toBe(1);
      expect(await db.userInvite.count({ where: { tenantId, userId: issued.userId } })).toBe(1);
      expect(email.send).toHaveBeenCalledTimes(2);

      for (const [{ text }] of email.send.mock.calls) {
        const token = decodeURIComponent(/#token=(\S+)/.exec(text)![1]);
        expect(JSON.stringify([issued, resent, written])).not.toContain(token);
      }
      for (const secret of ['new@example.test', 'accept-invite']) expect(JSON.stringify([issued, resent, written])).not.toContain(secret);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  it('new unlinked pending invite remains accepted without a profile requirement', async () => {
    await expect(service().accept(raw, 'isolated-password')).resolves.toEqual({ ok: true, userId });
  });

  // ---- K-A1 davet yolu (owner ek talimatı 30.10.2026): "davet kişi kartından" — gerçek DB ile yan etki ölçümü ----
  const issueAttempt = async (dto: any) => {
    const before = await snapshot();
    const sends = email.send.mock.calls.length;
    const result = await service().issue(actor, dto).then(value => ({ value, error: undefined as unknown }), error => ({ value: undefined, error }));
    return { result, unchanged: JSON.stringify(await snapshot()) === JSON.stringify(before), sent: email.send.mock.calls.length - sends };
  };

  it('K-A1: kartsız davet 400 — hesap, davet, bağ, audit ve e-posta yan etkisi YOK', async () => {
    const r = await issueAttempt({ email: 'kartsiz@example.test', name: 'Kart', surname: 'Siz' });
    expect(r.result.error).toBeInstanceOf(BadRequestException);
    expect(r.unchanged).toBe(true);
    expect(r.sent).toBe(0);
  });

  it('K-A1: çift kart (lawyerId + staffMemberId) 400 — yan etki YOK', async () => {
    const lawyer = await db.lawyer.create({ data: { tenantId, name: 'Çift', surname: 'Kart' } });
    const staff = await db.staffMember.create({ data: { tenantId, firstName: 'Çift', lastName: 'Kart', staffType: 'SEKRETER' } });
    const r = await issueAttempt({ email: 'cift@example.test', lawyerId: lawyer.id, staffMemberId: staff.id });
    expect(r.result.error).toBeInstanceOf(BadRequestException);
    expect(r.unchanged).toBe(true);
    expect(r.sent).toBe(0);
  });

  it('K-A1: başka kiracının kartı 400 — bu kiracıda ve diğer kiracıda yan etki YOK', async () => {
    const otherTenant = 'test-invite-other-' + randomUUID();
    await db.tenant.create({ data: { id: otherTenant, name: otherTenant, slug: otherTenant, lifecycle: 'ACTIVE' } });
    try {
      const foreign = await db.lawyer.create({ data: { tenantId: otherTenant, name: 'Yabancı', surname: 'Kart' } });
      const r = await issueAttempt({ email: 'yabanci@example.test', lawyerId: foreign.id });
      expect(r.result.error).toBeInstanceOf(BadRequestException);
      expect(r.unchanged).toBe(true);
      expect(r.sent).toBe(0);
      expect((await db.lawyer.findUniqueOrThrow({ where: { id: foreign.id } })).userId).toBeNull();
      expect(await db.user.count({ where: { tenantId: otherTenant } })).toBe(0);
    } finally {
      await db.lawyer.deleteMany({ where: { tenantId: otherTenant } });
      await db.tenant.deleteMany({ where: { id: otherTenant } });
    }
  });

  it.each(['lawyer', 'staff'])('%s: same-tenant card with a foreign office cannot issue or mutate a pending invitation', async kind => {
    const foreign = 'test-invite-foreign-' + randomUUID();
    await db.tenant.create({ data: { id: foreign, name: foreign, slug: foreign, lifecycle: 'ACTIVE' } });
    try {
      const own = await db.office.create({ data: { tenantId, name: 'Own' } });
      const { id: officeId } = await db.office.create({ data: { tenantId: foreign, name: 'Other' } });
      const card = kind === 'lawyer'
        ? await db.lawyer.create({ data: { tenantId, officeId, name: 'Pending', surname: 'Lawyer' } })
        : await db.staffMember.create({ data: { tenantId, officeId, firstName: 'Pending', lastName: 'Staff', staffType: 'DIGER' } });
      const target = kind === 'lawyer' ? { lawyerId: card.id } : { staffMemberId: card.id };
      const attempt = await issueAttempt({ ...target, email: 'new@example.test' });
      expect(attempt).toMatchObject({ result: { error: { status: 404 } }, unchanged: true, sent: 0 });

      // Simulate a previously issued invitation with a mismatched card.
      const where = { id: card.id };
      if (kind === 'lawyer') await db.lawyer.update({ where, data: { userId } });
      else await db.staffMember.update({ where, data: { userId } });
      const before = await snapshot();
      await expect(service().accept(raw, 'isolated-password')).rejects.toMatchObject({ status: 400 });
      await expect(service().resend(actor, inviteId)).rejects.toMatchObject({ status: 404 });
      await expect(service().revoke(actor, inviteId)).rejects.toMatchObject({ status: 404 });
      expect(await snapshot()).toEqual(before);
      expect(email.send).not.toHaveBeenCalled();

      if (kind === 'lawyer') await db.lawyer.update({ where, data: { officeId: own.id } });
      else await db.staffMember.update({ where, data: { officeId: own.id } });
      await expect(service().accept(raw, 'isolated-password')).resolves.toMatchObject({ ok: true, userId });
    } finally {
      await db.lawyer.deleteMany({ where: { tenantId } });
      await db.staffMember.deleteMany({ where: { tenantId } });
      await db.tenant.deleteMany({ where: { id: foreign } });
    }
  });

  it.each(['LAWYER', 'STAFF'])('%s: a freeze committed during an account lock wait blocks old invite activation and resend', async entityType => {
    const card = entityType === 'LAWYER'
      ? await db.lawyer.create({ data: { tenantId, userId, name: 'Pending', surname: 'Lawyer' } })
      : await db.staffMember.create({ data: { tenantId, userId, firstName: 'Pending', lastName: 'Staff', staffType: 'DIGER' } });
    const result = await whileAccountBlocked(userId, () => service(other).accept(raw, 'isolated-password'), tx =>
      tx.auditLog.create({ data: {
        tenantId, userId: actor.id, entityType, entityId: card.id, actorType: 'USER',
        action: 'OFFICE_ACCESS_FROZEN', decisionResult: 'SUCCESS',
      } }));
    expect(result).toMatchObject({ status: 'rejected', reason: { status: 400 } });
    const before = await snapshot();
    await expect(service().resend(actor, inviteId)).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual(before);
    expect(email.send).not.toHaveBeenCalled();
    await expect(service().revoke(actor, inviteId)).resolves.toEqual({ inviteId, revoked: true });
  });

  it('K-A1: zaten bağlı kart 409 — yan etki YOK; mevcut bağ değişmez', async () => {
    const linked = await db.lawyer.create({ data: { tenantId, userId, name: 'Bağlı', surname: 'Kart' } });
    const r = await issueAttempt({ email: 'bagli@example.test', lawyerId: linked.id });
    expect(r.result.error).toBeInstanceOf(ConflictException);
    expect(r.unchanged).toBe(true);
    expect(r.sent).toBe(0);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: linked.id } })).userId).toBe(userId);
  });

  it.each(['lawyerId', 'staffMemberId'] as const)('K-A1: %s pasifleştirilirken pending hesap devralınmaz', async key => {
    await db.userInvite.update({ where: { id: inviteId }, data: { revokedAt: new Date() } });
    const card = key === 'lawyerId'
      ? await db.lawyer.create({ data: { tenantId, name: 'Pending', surname: 'Lawyer' } })
      : await db.staffMember.create({ data: { tenantId, firstName: 'Pending', lastName: 'Staff', staffType: 'SEKRETER' } });
    const before = await snapshot();
    const held = deferred();
    const deactivate = db.$transaction(async tx => {
      if (key === 'lawyerId') await tx.lawyer.update({ where: { id: card.id }, data: { isActive: false } });
      else await tx.staffMember.update({ where: { id: card.id }, data: { isActive: false } });
      held.resolve();
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const waiting = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (waiting.length > 0) {
          return tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE SKIP LOCKED`;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Davet kart kilidini beklemedi');
    });
    await bounded(held.promise);
    const issue = service(other).issue(actor, { email: 'pending@example.test', [key]: card.id }).catch(error => error);
    const [available, result] = await Promise.all([deactivate, issue]);
    expect(available).toEqual([{ id: userId }]);
    expect(result).toBeInstanceOf(BadRequestException);
    const after = await snapshot();
    expect(after.users).toEqual(before.users);
    expect(after.invites).toEqual(before.invites);
    expect(after.audit).toEqual(before.audit);
    expect((key === 'lawyerId' ? after.lawyers : after.staff)[0]).toMatchObject({ isActive: false, userId: null });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('K-A1: pasif kart 400 — yan etki YOK', async () => {
    const passive = await db.lawyer.create({ data: { tenantId, name: 'Pasif', surname: 'Kart', isActive: false } });
    const r = await issueAttempt({ email: 'pasif@example.test', lawyerId: passive.id });
    expect(r.result.error).toBeInstanceOf(BadRequestException);
    expect(r.unchanged).toBe(true);
    expect(r.sent).toBe(0);
  });

  it('K-A1: geçerli avukat kartı → tek pending hesap (ad / soyad KARTTAN), kart bağlandı, tek davet, tek e-posta', async () => {
    const card = await db.lawyer.create({ data: { tenantId, name: 'Kartlı', surname: 'Avukat' } });
    const before = await snapshot();
    const res = await service().issue(actor, { email: 'kartli@example.test', name: 'Sahte', surname: 'Beyan', lawyerId: card.id });
    const created = await db.user.findUniqueOrThrow({ where: { id: res.userId } });
    expect(created).toMatchObject({ tenantId, name: 'Kartlı', surname: 'Avukat', isActive: false, passwordHash: null });
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: card.id } })).userId).toBe(res.userId);
    const after = await snapshot();
    expect(after.users.length).toBe(before.users.length + 1);
    expect(after.invites.length).toBe(before.invites.length + 1);
    expect(email.send).toHaveBeenCalledTimes(1);
  });
});
