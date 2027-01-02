import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import type { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { K73_KEYS } from '../../client/client-special-category-access';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { revokePersonAccessInTx } from '../revoke-person-access';
import { clientFinanceKey } from '../../work-scope-permission/client-finance-scope';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F04 revoke-person-access requires TEST_DATABASE_URL.');

(url ? describe : describe.skip)('F04 — eski erişimlerin işlemsel iptali (PostgreSQL)', () => {
  let db: PrismaClient;
  let audit: AuditService;
  let tenantId: string, otherTenant: string, actorUserId: string;
  const future = new Date(Date.now() + 86_400_000);
  const later = new Date(Date.now() + 2 * 86_400_000);
  const past = new Date(Date.now() - 86_400_000);
  const user = (active = false, pending = false) => db.user.create({
    data: {
      tenantId, isActive: active, role: active ? 'ADMIN' : 'USER', name: 'Sentetik', surname: 'F04',
      email: randomUUID() + '@example.test', passwordHash: pending ? null : 'sentetik',
    },
  });
  const input = (userId: string) => ({ tenantId, userId, actorUserId, requestId: 'synthetic', actorRole: 'ADMIN', authoritySource: 'F01_H2', source: 'LAWYER_REACTIVATE' as const });
  const lock = (tx: Prisma.TransactionClient, id: string) =>
    tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${id} FOR UPDATE`;
  const revoke = (id: string) => db.$transaction(async tx => {
    await lock(tx, id);
    return revokePersonAccessInTx(tx, input(id), audit);
  });
  const grant = (subjectUserId: string, extra: Partial<Prisma.PermissionGrantUncheckedCreateInput> = {}) =>
    db.permissionGrant.create({ data: { tenantId, subjectUserId, permissionKey: 'office.tasks.view_all', scope: 'GLOBAL', ...extra } });
  const token = (userId: string) => ({ tenantId, userId, tokenHash: randomUUID(), expiresAt: future });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    audit = new AuditService(db as PrismaService);
    tenantId = 'f04-revoke-' + randomUUID();
    otherTenant = 'f04-revoke-' + randomUUID();
    for (const id of [tenantId, otherTenant]) await db.tenant.create({ data: { id, slug: id, name: 'Sentetik' } });
    actorUserId = (await user(true)).id;
  });
  afterAll(async () => { await db?.$disconnect(); });

  it('ileri başlangıç ve tüm kapsamlar dahil ALLOW kapanır, DENY, bitmiş izin ve diğer büro/kişi korunur', async () => {
    const { id, email, passwordHash, tokenVersion } = await user();
    const expired = [
      await grant(id),
      await grant(id, { permissionKey: K73_KEYS.CREATE, validFrom: future, validUntil: later }),
      await grant(id, { scope: 'TEAM', permissionKey: 'client.example', validFrom: future, validUntil: later }),
      await grant(id, { scope: 'DIRECT_REPORTS', validFrom: future }),
      await grant(id, { permissionKey: clientFinanceKey('sentetik-muvekkil') }),
    ];
    const keep = [
      await grant(id, { effect: 'DENY' }),
      await grant(id, { effect: 'DENY', validFrom: future, scope: 'TEAM' }),
      await grant(id, { validFrom: past, validUntil: past }),
      await grant(id, { tenantId: otherTenant }),
      await grant(actorUserId),
    ];
    const reset = await db.passwordResetToken.create({ data: token(id) });
    const used = await db.passwordResetToken.create({ data: { ...token(id), consumedAt: past } });
    const invite = await db.userInvite.create({ data: { ...token(id), email } });
    const accepted = await db.userInvite.create({ data: { ...token(id), email, consumedAt: past } });
    expect(await revoke(id)).toEqual({
      expiredAllowCount: 5, revokedK73Count: 0, revokedInviteCount: 1, revokedResetTokenCount: 1,
      pendingInviteAccount: false, sessionsInvalidated: true,
    });
    for (const g of expired) {
      const after = await db.permissionGrant.findUniqueOrThrow({ where: { id: g.id } });
      expect(after.validUntil).toEqual(expect.any(Date));
      expect(after.validUntil!.getTime()).toBeLessThanOrEqual(Date.now());
      expect(after.validFrom).toEqual(g.validFrom);
    }
    for (const g of keep) expect(await db.permissionGrant.findUniqueOrThrow({ where: { id: g.id } })).toEqual(g);
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ isActive: false, passwordHash, tokenVersion: tokenVersion + 1 });
    expect(await db.passwordResetToken.findUniqueOrThrow({ where: { id: reset.id } })).toMatchObject({ revokedAt: expect.any(Date) });
    expect(await db.passwordResetToken.findUniqueOrThrow({ where: { id: used.id } })).toEqual(used);
    expect(await db.userInvite.findUniqueOrThrow({ where: { id: invite.id } })).toMatchObject({ revokedAt: expect.any(Date) });
    expect(await db.userInvite.findUniqueOrThrow({ where: { id: accepted.id } })).toEqual(accepted);
    const log = await db.auditLog.findFirstOrThrow({ where: { tenantId, entityId: id, userId: actorUserId, action: 'PERSON_ACCESS_REVOKED' } });
    expect(log.metadata).toMatchObject({ source: 'LAWYER_REACTIVATE', expiredAllowCount: 5 });
    for (const secret of [email, passwordHash!, reset.tokenHash, invite.tokenHash]) expect(JSON.stringify(log)).not.toContain(secret);
  });

  it('K7.3 ileri tarihli bağını kapatır, süreli izin geçmişi korunur, denetim hatası bütün iptalleri geri alır', async () => {
    const { id, email, tokenVersion } = await user(false, true);
    const client = await db.client.create({ data: { tenantId, name: 'Sentetik', type: 'PERSON' } });
    const timed = await grant(id, { permissionKey: K73_KEYS.READ, validFrom: future, validUntil: later });
    const scoped = await db.clientSpecialCategoryGrantScope.create({ data: { tenantId, permissionGrantId: timed.id, clientId: client.id } });
    const ordinary = await grant(id);
    const invite = await db.userInvite.create({ data: { ...token(id), email } });
    const reset = await db.passwordResetToken.create({ data: token(id) });
    const sink: Pick<AuditService, 'logInTransaction'> = {
      async logInTransaction(tx, entry) {
        if (entry.action === 'PERSON_ACCESS_REVOKED') throw new Error('sentetik denetim hatası');
        return audit.logInTransaction(tx, entry);
      },
    };
    await expect(db.$transaction(async tx => {
      await lock(tx, id);
      return revokePersonAccessInTx(tx, input(id), sink);
    })).rejects.toThrow('sentetik denetim hatası');
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ tokenVersion });
    expect(await db.permissionGrant.findUniqueOrThrow({ where: { id: ordinary.id } })).toEqual(ordinary);
    expect(await db.clientSpecialCategoryGrantScope.findUniqueOrThrow({ where: { id: scoped.id } })).toEqual(scoped);
    expect(await db.userInvite.findUniqueOrThrow({ where: { id: invite.id } })).toEqual(invite);
    expect(await db.passwordResetToken.findUniqueOrThrow({ where: { id: reset.id } })).toEqual(reset);
    expect(await db.auditLog.count({ where: { tenantId, action: 'CLIENT_SPECIAL_DATA_GRANTS_REVOKE' } })).toBe(0);
    expect(await revoke(id)).toMatchObject({ pendingInviteAccount: true, revokedK73Count: 1 });
    expect(await db.permissionGrant.findUniqueOrThrow({ where: { id: timed.id } })).toEqual(timed);
    expect(await db.clientSpecialCategoryGrantScope.findUniqueOrThrow({ where: { id: scoped.id } })).toMatchObject({
      revokedByUserId: actorUserId, revokedAt: expect.any(Date), revokeReason: 'LAWYER_REACTIVATE',
    });
    expect(await db.auditLog.count({ where: { tenantId, action: 'CLIENT_SPECIAL_DATA_GRANTS_REVOKE' } })).toBe(1);
  });

  it('e-posta uyuşmazlığı veya tüketilmiş davet varsa parolasız hesabı bağ çözmeye uygun göstermez', async () => {
    for (const consumed of [false, true]) {
      const { id, email } = await user(false, true);
      const unresolved = await db.userInvite.create({
        data: { ...token(id), email: consumed ? email : randomUUID() + '@example.test', expiresAt: past },
      });
      if (consumed) await db.userInvite.create({ data: { ...token(id), email, consumedAt: past } });
      expect(await revoke(id)).toMatchObject({ pendingInviteAccount: false, revokedInviteCount: 1 });
      expect(await db.userInvite.findUniqueOrThrow({ where: { id: unresolved.id } })).toMatchObject({ revokedAt: expect.any(Date) });
    }
  });

  it('etkin veya başka bürodaki hesapta yazmaz', async () => {
    const target = await user(true);
    const existing = await grant(target.id);
    await expect(revoke(target.id)).rejects.toBeInstanceOf(ConflictException);
    await expect(db.$transaction(tx => revokePersonAccessInTx(tx, { ...input(target.id), tenantId: otherTenant }, audit)))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(await db.user.findUniqueOrThrow({ where: { id: target.id } })).toEqual(target);
    expect(await db.permissionGrant.findUniqueOrThrow({ where: { id: existing.id } })).toEqual(existing);
  });

  it('kapatma User kilidini aldıktan sonra bekleyen izin yazıcısı yeni ALLOW bırakamaz', async () => {
    const { id } = await db.user.create({ data: {
      tenantId, isActive: true, role: 'USER', name: 'Sentetik', surname: 'F04', email: randomUUID() + '@example.test',
    } });
    const lawyer = await db.lawyer.create({ data: { tenantId, userId: id, name: 'Sentetik', surname: 'F04' } });
    const grants = new WorkScopePermissionService(db as PrismaService, audit);
    let write: Promise<unknown> | undefined;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "id" = ${lawyer.id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      await lock(tx, id);
      await tx.user.update({ where: { id, tenantId }, data: { isActive: false } });
      write = grants.grant(tenantId, actorUserId, {
        personType: 'lawyer', personId: lawyer.id, key: 'office.tasks.view_all', effect: 'ALLOW', reason: 'Sentetik F04',
      }).catch(e => e);
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
        waiting = row.waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await revokePersonAccessInTx(tx, { ...input(id), source: 'OFFBOARDING' }, audit);
    }, { timeout: 10_000 });
    expect(await write).toBeInstanceOf(NotFoundException);
    expect(await db.permissionGrant.count({ where: { tenantId, subjectUserId: id } })).toBe(0);
  });
});
