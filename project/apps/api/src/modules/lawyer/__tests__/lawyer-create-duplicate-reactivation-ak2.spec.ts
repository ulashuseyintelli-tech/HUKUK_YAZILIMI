import { ForbiddenException } from '@nestjs/common';
import 'reflect-metadata';
import { LawyerService } from '../lawyer.service';
import { CaseService } from '../../case/case.service';
import { SeedService } from '../../seed/seed.service';

type Row = Record<string, any>;
const TENANT = 't1';

// lawyer-privileged-field-guard / AK-2 create spec'leriyle aynı aktör fikstürleri.
const ADMIN = { userId: 'admin1', role: 'ADMIN' };
const PARTNER_ACTOR = { userId: 'p1', role: 'USER' };
const partnerUser = { tenantId: TENANT, isActive: true, lawyer: { isActive: true, tenantId: TENANT, lawyerRank: 'PARTNER' } };
const DELEGATE_ACTOR = { userId: 'd1', role: 'USER' };
const delegateUser = { tenantId: TENANT, isActive: true, lawyer: { isActive: true, tenantId: TENANT, lawyerRank: 'AUTHORIZED' } };
const MANAGER_ACTOR = { userId: 'm1', role: 'USER' };
const managerUser = { tenantId: TENANT, isActive: true, lawyer: { isActive: true, tenantId: TENANT, lawyerRank: 'MANAGER' } };
const STAFF_ACTOR = { userId: 's1', role: 'USER' };
const staffUser = { tenantId: TENANT, isActive: true, lawyer: null };

/** Pasif kayıt fikstürü — varsayılanı AYRICALIKSIZ (LAWYER / false / false / false). */
const baseRow = (over: Row = {}): Row => ({
  id: 'L-X',
  tenantId: TENANT,
  officeId: 'O1',
  name: 'Ayşe',
  surname: 'Kaya',
  barNumber: 'B-100',
  tckn: '11111111110',
  title: 'Av.',
  role: 'EMPLOYEE',
  isActive: false,
  lawyerRank: 'LAWYER',
  canModifyOtherPermissions: false,
  permissionsLocked: false,
  canApproveOfficeActions: false,
  userId: null,
  ...over,
});

// settings/office LawyerModal'ın AYRICALIKSIZ create gövdesi (form varsayılanı; page.tsx:1605-1619).
const UI_LAWYER_BODY = {
  name: 'Ayşe',
  surname: 'Kaya',
  lawyerRank: 'LAWYER',
  canModifyOtherPermissions: false,
  permissionsLocked: false,
  canApproveOfficeActions: false,
  defaultPermissions: {
    canEditCase: true, canGenerateDocs: true, canSyncUYAP: false, canViewFinance: true,
    canEditFinance: false, canChangeStatus: false, canEditParties: false,
  },
};

// F04: mükerrer tespiti yalnız okur. Ayrı uçtaki CAS ve rollback gerçek DB ile doğrulanır.
const build = (opts: { rows: Row[]; actorUser?: unknown; approverEligible?: boolean }) => {
  const store = new Map<string, Row>(opts.rows.map((r) => [r.id, { ...r }]));
  const prisma: any = {
    lawyer: {
      findMany: jest.fn(async ({ where }: any) => [...store.values()].filter(r => r.tenantId === where.tenantId)),
      update: jest.fn(), create: jest.fn(),
    },
    office: { findUnique: jest.fn(), create: jest.fn() },
    user: {
      findFirst: jest.fn(async ({ where }: any) => {
        const user = opts.actorUser as Row | undefined;
        return user?.tenantId === where.tenantId && user?.isActive ? user : null;
      }),
    },
    $transaction: jest.fn(),
  };
  const audit: any = { log: jest.fn(), logInTransaction: jest.fn() };
  const officeApproval: any = {
    isF01ActorAuthorized: jest.fn(async () => !!opts.actorUser),
    isApproverEligible: jest.fn(async () => opts.approverEligible === true),
  };
  const svc = new LawyerService(prisma, audit, officeApproval);
  return { svc, prisma, audit, store, officeApproval };
};

/** Hiçbir yazma YAPILMADIĞINI kanıtlar (yeniden etkinleştirme, transaction, audit, ofis, yeni kayıt). */
const expectNoWrite = (h: { prisma: any; audit: any; store: Map<string, Row> }, id: string) => {
  expect(h.store.get(id)!.isActive).toBe(false);
  expect(h.prisma.lawyer.update).not.toHaveBeenCalled();
  expect(h.prisma.$transaction).not.toHaveBeenCalled();
  expect(h.prisma.lawyer.create).not.toHaveBeenCalled();
  expect(h.prisma.office.findUnique).not.toHaveBeenCalled();
  expect(h.prisma.office.create).not.toHaveBeenCalled();
  expect(h.audit.logInTransaction).not.toHaveBeenCalled();
  expect(h.audit.log).not.toHaveBeenCalled();
};

const PRIVILEGED_RECORDS: Array<[string, Row]> = [
  ['lawyerRank=PARTNER', { lawyerRank: 'PARTNER' }],
  ['lawyerRank=MANAGER', { lawyerRank: 'MANAGER' }],
  ['canModifyOtherPermissions=true', { lawyerRank: 'AUTHORIZED', canModifyOtherPermissions: true }],
  ['permissionsLocked=true', { permissionsLocked: true }],
  ['canApproveOfficeActions=true (delege bayrağı)', { lawyerRank: 'AUTHORIZED', canApproveOfficeActions: true }],
];

describe('AK-2 — yetkisiz aktör pasif AYRICALIKLI kaydı yeniden etkinleştiremez: 403, hiçbir yazma yok', () => {
  it.each(PRIVILEGED_RECORDS)('delege, AYRICALIKSIZ UI gövdesiyle (ad eşleşmesi) pasif %s kaydı → 403', async (_l, over) => {
    const h = build({ rows: [baseRow(over)], actorUser: delegateUser });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never, DELEGATE_ACTOR)).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('baro no eşleşmesiyle pasif PARTNER → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: delegateUser });
    await expect(
      h.svc.create(TENANT, { name: 'Başka', surname: 'Ad', barNumber: 'B-100' } as never, DELEGATE_ACTOR),
    ).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('TCKN eşleşmesiyle pasif PARTNER → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: delegateUser });
    await expect(
      h.svc.create(TENANT, { name: 'Başka', surname: 'Ad', tckn: '11111111110' } as never, DELEGATE_ACTOR),
    ).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('MANAGER aktör (F01 aktörü, H2 otoritesi DEĞİL) → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: managerUser });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never, MANAGER_ACTOR)).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('bağlı avukatı olmayan personel → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: staffUser });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never, STAFF_ACTOR)).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('aktör YOK (iç çağrı) → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })] });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never)).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('atıf yetki DEĞİLDİR: aktör yok + atıf → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })] });
    await expect(
      h.svc.create(TENANT, UI_LAWYER_BODY as never, undefined, { userId: 'u-case' }),
    ).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it("başka tenant'ın PARTNER'ı → 403", async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: { ...partnerUser, tenantId: 'other' } });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never, PARTNER_ACTOR)).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('pasif PARTNER aktör → 403', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: { ...partnerUser, isActive: false } });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never, PARTNER_ACTOR)).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('ret mesajı kişi veya durum bilgisi vermez', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })], actorUser: delegateUser });
    await expect(h.svc.create(TENANT, UI_LAWYER_BODY as never, DELEGATE_ACTOR)).rejects.toThrow("Bu işlem için yetkiniz yok.");
  });
});

describe('F04 — yetkili mükerrer incelemesi', () => {
  it.each(PRIVILEGED_RECORDS)('ADMIN pasif %s kaydında 409 alır, hiçbir yazma yok', async (_label, values) => {
    const h = build({ rows: [baseRow(values)], actorUser: { tenantId: TENANT, role: 'ADMIN', isActive: true } });
    await expect(h.svc.create(TENANT, { name: 'Yeni', surname: 'Ad', barNumber: 'B-100' }, ADMIN))
      .rejects.toMatchObject({ status: 409, response: { code: 'LAWYER_REACTIVATION_REVIEW' } });
    expectNoWrite(h, 'L-X');
  });

  it('aynı ad, farklı TCKN: bağlı PARTNER inceleme ister, kayıt dönmez', async () => {
    const h = build({ rows: [baseRow()], actorUser: partnerUser, approverEligible: true });
    await expect(h.svc.create(TENANT, { ...UI_LAWYER_BODY, tckn: '22222222220' } as never, PARTNER_ACTOR))
      .rejects.toMatchObject({ status: 409, response: { code: 'LAWYER_IDENTITY_REVIEW' } });
    expectNoWrite(h, 'L-X');
  });

  it('iki ayrı aktif kartta eşleşen numaralar belirsizdir', async () => {
    const h = build({ rows: [baseRow({ isActive: true }), baseRow({
      id: 'L-Y', barNumber: 'B-200', tckn: '22222222220', isActive: true,
    })] });
    await expect(h.svc.create(TENANT, { name: 'Yeni', surname: 'Ad', barNumber: 'B-100', tckn: '22222222220' }))
      .rejects.toMatchObject({ status: 409, response: { code: 'LAWYER_IDENTITY_REVIEW' } });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('aktif mükerrer baro numarasıyla eski sözleşmeyi korur', async () => {
    const h = build({ rows: [baseRow({ isActive: true })] });
    await expect(h.svc.create(TENANT, { name: 'Yeni', surname: 'Ad', barNumber: 'B-100' }))
      .resolves.toMatchObject({ id: 'L-X', isActive: true, _existingReturned: true, _reactivated: false });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('AK-2 — iç çağıranlar da aynı sınırdan geçer', () => {
  it('dosya içi avukat (POST /cases): pasif PARTNER eşleşmesi → 403, hiçbir avukat yazması yok', async () => {
    const h = build({ rows: [baseRow({ lawyerRank: 'PARTNER' })] });
    const caseSvc: any = Object.create(CaseService.prototype);
    caseSvc.lawyerService = h.svc;
    await expect(
      caseSvc.resolveInlinePartiesInTx(
        TENANT,
        { lawyers: [{ name: 'Ayşe', surname: 'Kaya' }] },
        { userId: 'u-case', tenantId: TENANT, role: 'USER' },
      ),
    ).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('B3 dosya içi avukat: yaşam döngüsü yetkisi olmayan aktör ayrıcalıksız pasif eşleşmeyi etkinleştiremez → 403', async () => {
    const h = build({ rows: [baseRow()], approverEligible: false });
    const caseSvc: any = Object.create(CaseService.prototype);
    caseSvc.lawyerService = h.svc;
    await expect(
      caseSvc.resolveInlinePartiesInTx(
        TENANT,
        { lawyers: [{ name: 'Ayşe', surname: 'Kaya' }] },
        { userId: 'u-case', tenantId: TENANT, role: 'USER' },
      ),
    ).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });

  it('yetkili sihirbaz aktörü yalnız ön kontrolde inceleme yanıtı alır, taraf yazılmaz', async () => {
    const h = build({ rows: [baseRow()], actorUser: partnerUser, approverEligible: true });
    const caseSvc: any = Object.create(CaseService.prototype);
    caseSvc.lawyerService = h.svc;
    const dto = { lawyers: [{ name: 'Ayşe', surname: 'Kaya', barNumber: 'B-100' }] };
    await expect(caseSvc.resolveInlinePartiesInTx(TENANT, dto, { ...PARTNER_ACTOR, tenantId: TENANT }))
      .rejects.toMatchObject({ status: 409, response: { code: 'LAWYER_REACTIVATION_REVIEW' } });
    expectNoWrite(h, 'L-X');
  });

  it('seedLawyers: seed satırı pasif PARTNER\'la eşleşirse (baro no 12345) → 403, hiçbir yazma yok', async () => {
    const h = build({ rows: [baseRow({ name: 'Zeki', surname: 'Zor', barNumber: '12345', tckn: null, lawyerRank: 'PARTNER' })] });
    const seed = new SeedService({} as any, { log: jest.fn(), logInTransaction: jest.fn() } as any, {} as any, undefined, h.svc);
    await expect(seed.seedLawyers(TENANT, { userId: 'u-seed' })).rejects.toThrow(ForbiddenException);
    expectNoWrite(h, 'L-X');
  });
});
