/**
 * RFA-013 — ClientPortalUser reactivate-on-recreate.
 *
 * clientId @unique → disable (isActive=false) sonra tekrar createPortalUser eskiden 400 veriyordu
 * (inaktif satır clientId'yi tutuyordu). Fix: aktif=409, inaktif=AYNI id reactivate (yeni şifre →
 * eski geçersiz, resetToken temizle), email collision GLOBAL guard (login email-global).
 *
 * NOT (C0 bypass fix): createPortalUser artık clientPortalUser + client.update + audit'i AYNI
 * $transaction içinde yapar. Harness tx mock'u üzerinden bu yazımları doğrular.
 */

import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PortalService } from '../portal.service';
import { PORTAL_PASSWORD_MIN_LENGTH } from '../dto/portal-password.dto';
import { withFakeFinance } from '../../../../test/finance-access-tx';

function build(over: any = {}) {
  // Y-18: müvekkilin dosyası yok; etkin büro kullanıcısında dosya kapsamı geçer (kapsam K11 spec'inin [8] kolunda ölçülür).
  const scope = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'aktor' }) },
    findMany: jest.fn().mockResolvedValue([{ id: 'c1', _count: { caseClients: 0 }, caseClients: [] }]),
  };
  const tx = {
    user: scope.user,
    // D5-DIAG-R01: yazımdan önce transaction içinde adres kilidi + çakışma ölçümü (bu dosyada çakışma yok).
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn(async (sql: any) => Array.isArray(sql) ? [{ id: 'c1', isActive: true, hasPortalAccess: false, portalUserId: null }] : []),
    client: {
      findMany: scope.findMany,
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'c1', hasPortalAccess: false, portalUserId: null }),
      update: jest.fn().mockImplementation((a: any) => Promise.resolve({ id: a.where.id, ...a.data })),
    },
    clientPortalUser: {
      update: jest.fn().mockImplementation((a: any) => Promise.resolve({ id: a.where.id, ...a.data })),
      create: jest.fn().mockImplementation((a: any) => Promise.resolve({ id: 'NEWPU', ...a.data })),
      updateMany: jest.fn().mockResolvedValue({}),
    },
  };
  withFakeFinance(tx, { tenantId: 't1', views: { 'u-test': ['c1'] } }); // soru 17 (B): hesabı açan kişi bu müvekkilin mali iznini taşır
  const prisma = {
    user: scope.user,
    client: { findMany: scope.findMany, findFirst: jest.fn().mockResolvedValue({ id: 'c1', tenantId: 't1', isActive: true, hasPortalAccess: false, portalUserId: null }) },
    clientPortalUser: {
      findFirst: jest.fn().mockResolvedValue(null), // email collision check
      findUnique: jest.fn().mockResolvedValue(null), // by clientId
      ...over.clientPortalUser,
    },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    // D5-DIAG-R01: hesap açma çakışma kapısının biçim farkı sorgusu; bu dosyada başka müvekkilde aynı adres yok.
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  if (over.client) Object.assign(prisma.client, over.client);
  const audit = { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn() };
  // Task 10-S: bu dosya createPortalUser'ı gerçekten çağırıyor → officeApproval eligible:true olmalı
  // (bu testler dup/reactivate/conflict mantığını doğruluyor, capability'yi DEĞİL).
  const officeApproval = {
    isApproverEligible: jest.fn().mockResolvedValue(true),
    isApproverEligibleInTx: jest.fn().mockResolvedValue(true), // K4-3: kilitli tx içi yetkili karar
  };
  const svc = new PortalService(prisma as any, {} as any, audit as any, officeApproval as any, {} as any, {} as any);
  return { svc, prisma, tx, audit };
}

describe('RFA-013 createPortalUser reactivate', () => {
  it('inaktif mevcut → AYNI id reactivate (yeni şifre, resetToken null), create ÇAĞRILMAZ', async () => {
    const { svc, tx } = build({
      clientPortalUser: { findUnique: jest.fn().mockResolvedValue({ id: 'PU1', isActive: false, email: 'old@x.com' }) },
    });
    const res: any = await svc.createPortalUser('c1', 'new@x.com', 'YeniSifre123', 't1', { userId: 'u-test' });

    expect(res._reactivated).toBe(true);
    expect(res.portalUserId).toBe('PU1');
    expect(tx.clientPortalUser.create).not.toHaveBeenCalled();
    const upd = tx.clientPortalUser.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: 'PU1' });
    expect(upd.data.isActive).toBe(true);
    expect(upd.data.email).toBe('new@x.com');
    expect(upd.data.resetToken).toBeNull();
    expect(upd.data.resetTokenExp).toBeNull();
    // güvenlik: yeni şifre geçerli, eski şifre geçersiz
    expect(await bcrypt.compare('YeniSifre123', upd.data.passwordHash)).toBe(true);
    expect(await bcrypt.compare('EskiSifre', upd.data.passwordHash)).toBe(false);
  });

  it('aktif mevcut (aynı clientId) → 409, create/update ÇAĞRILMAZ', async () => {
    const { svc, tx } = build({
      clientPortalUser: { findUnique: jest.fn().mockResolvedValue({ id: 'PU2', isActive: true }) },
    });
    await expect(svc.createPortalUser('c1', 'a@x.com', 'YeniSifre123', 't1', { userId: 'u-test' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.clientPortalUser.create).not.toHaveBeenCalled();
    expect(tx.clientPortalUser.update).not.toHaveBeenCalled();
  });

  it('başka AKTİF user aynı email (GLOBAL) → 409', async () => {
    const { svc, prisma, tx } = build({
      clientPortalUser: { findFirst: jest.fn().mockResolvedValue({ id: 'OTHER', email: 'dup@x.com' }) },
    });
    await expect(svc.createPortalUser('c1', 'dup@x.com', 'YeniSifre123', 't1', { userId: 'u-test' })).rejects.toBeInstanceOf(ConflictException);
    // email guard findUnique'ten ÖNCE → clientId create/update yok
    expect(tx.clientPortalUser.create).not.toHaveBeenCalled();
    // guard global + self hariç (clientId not c1)
    expect(prisma.clientPortalUser.findFirst.mock.calls[0][0].where).toMatchObject({ email: 'dup@x.com', isActive: true, clientId: { not: 'c1' } });
  });

  it('hiç mevcut yok → düz create', async () => {
    const { svc, tx } = build();
    const res: any = await svc.createPortalUser('c1', 'fresh@x.com', 'YeniSifre123', 't1', { userId: 'u-test' });
    expect(tx.clientPortalUser.create).toHaveBeenCalledTimes(1);
    expect(res.portalUserId).toBe('NEWPU');
  });
});

// F09 R03 PR-8 (tercih 10): ilk portal parolası ve yeniden açmada verilen parola, sıfırlama / değiştirme ile AYNI tek
// tanıma (`PORTAL_PASSWORD_MIN_LENGTH`) tabidir. Ret, her yazmadan / denetim kaydından ÖNCE gelir.
describe('F09 R03 tercih 10 — createPortalUser ilk parola asgari uzunluk (servis düzeyi)', () => {
  const SHORT = 'a'.repeat(PORTAL_PASSWORD_MIN_LENGTH - 1);
  const MINIMAL = 'a'.repeat(PORTAL_PASSWORD_MIN_LENGTH);
  const expectNoWrite = ({ prisma, tx, audit }: ReturnType<typeof build>) => {
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.clientPortalUser.create).not.toHaveBeenCalled();
    expect(tx.clientPortalUser.update).not.toHaveBeenCalled();
    expect(tx.client.update).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  };

  it.each([['7 karakter', SHORT], ['boş dize', '']])('ilk oluşturma — %s → 400, yazma ve denetim kaydı YOK', async (_d, password) => {
    const h = build();
    const e = await h.svc.createPortalUser('c1', 'fresh@x.com', password, 't1', { userId: 'u-test' }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toBe(`Şifre en az ${PORTAL_PASSWORD_MIN_LENGTH} karakter olmalıdır`);
    expectNoWrite(h);
  });

  it('yeniden açma (kapalı hesap) — 7 karakter → 400; hesap satırına dokunulmaz', async () => {
    const h = build({ clientPortalUser: { findUnique: jest.fn().mockResolvedValue({ id: 'PU1', isActive: false, email: 'old@x.com' }) } });
    await expect(h.svc.createPortalUser('c1', 'new@x.com', SHORT, 't1', { userId: 'u-test' })).rejects.toBeInstanceOf(BadRequestException);
    expectNoWrite(h);
    expect(h.prisma.clientPortalUser.findUnique).not.toHaveBeenCalled(); // ret, hesap okumasından da ÖNCE
  });

  it('sınır değeri (8 karakter) kabul edilir ve hash o parolayı doğrular; varsayılan / üretilmiş parola YOK', async () => {
    const h = build();
    await h.svc.createPortalUser('c1', 'fresh@x.com', MINIMAL, 't1', { userId: 'u-test' });
    const data = h.tx.clientPortalUser.create.mock.calls[0][0].data;
    expect(await bcrypt.compare(MINIMAL, data.passwordHash)).toBe(true);
  });

  it('sıra: yetkisiz aktör kısa parolayla da 403 alır (yetki kontrolü parola kuralından ÖNCE)', async () => {
    const h = build();
    (h.svc as any).officeApproval.isApproverEligible.mockResolvedValue(false);
    await expect(h.svc.createPortalUser('c1', 'fresh@x.com', SHORT, 't1', { userId: 'u-test' })).rejects.toBeInstanceOf(ForbiddenException);
    expectNoWrite(h);
  });

  it('sıra: yetkili aktör + pasif müvekkil + kısa parola → 400 (parola kuralı durum-bağımlı 409\'dan ÖNCE)', async () => {
    const h = build({ client: { findFirst: jest.fn().mockResolvedValue({ id: 'c1', tenantId: 't1', isActive: false }) } });
    await expect(h.svc.createPortalUser('c1', 'fresh@x.com', SHORT, 't1', { userId: 'u-test' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(h.svc.createPortalUser('c1', 'fresh@x.com', MINIMAL, 't1', { userId: 'u-test' })).rejects.toBeInstanceOf(ConflictException);
    expectNoWrite(h);
  });
});
