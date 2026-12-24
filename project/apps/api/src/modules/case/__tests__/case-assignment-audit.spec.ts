/**
 * PR-ASSIGN-4c — atama audit + batchUpdate tenant guard testleri.
 *
 * - addCaseLawyer → CASE_LAWYER CREATE audit (4b'nin demote UPDATE audit'i ayrı kalır).
 * - removeCaseLawyer → CASE_LAWYER DELETE audit (4b'nin promote UPDATE audit'i ayrı kalır).
 * - batchUpdate → sorumluPersonelId tenant-validate (yoksa BadRequest) + tek özet CASE UPDATE audit.
 *
 * Mock prisma + $transaction passthrough + auditService override (3a/4b deseni).
 */

import { BadRequestException } from '@nestjs/common';
import { CaseService } from '../case.service';
import { withCaseOrderTransaction } from '../../../common/__tests__/case-order-prisma.mock';

// Bu testin çıkarılan avukatı hesapsızdır. Gerçek kilit sırası K7.3 PG16 testindedir.
jest.mock('../../office-lifecycle/lifecycle-locks', () => ({
  ...jest.requireActual('../../office-lifecycle/lifecycle-locks'),
  lockPeople: jest.fn(async () => ({ userId: null })),
}));

const makeService = () => {
  const stub = {} as any;
  const service = new CaseService(stub, stub, stub, stub, stub, stub, stub, stub, stub, stub);
  // Ekip uyeligi (avukat ekleme / cikarma) F01 yonetim kuralina bagli (18.11.2026); bu testler denetim kaydini sinar -> aktor F01 yetkili.
  (service as any).officeApproval = {
    isF01WriteActorAuthorized: jest.fn(async () => true),
    isF01WriteActorAuthorizedInTx: jest.fn(async () => true),
  };
  // Yazi kilitli F01 degerlendirmesiyle ayni tx'te: testin atadigi sahte prisma'da $transaction yoksa gecis eklenir.
  let fakePrisma: any;
  Object.defineProperty(service, 'prisma', {
    configurable: true,
    get: () => fakePrisma,
    set: (value: any) => {
      fakePrisma = value;
      if (value && typeof value === 'object' && !value.$transaction) value.$transaction = async (cb: any) => cb(value);
    },
  });
  return service;
};

describe('ASSIGN-4c CaseService.addCaseLawyer — CASE_LAWYER CREATE audit', () => {
  it('avukat eklenince CREATE audit üretilir (newValues: lawyerId/role/isResponsible)', async () => {
    const service = makeService();
    const auditLog = jest.fn(async (_input?: unknown) => undefined);
    const txCreate = jest.fn(async ({ data }: any) => ({
      id: 'cl-new',
      lawyerId: data.lawyerId,
      role: data.role,
      isResponsible: data.isResponsible,
      lawyer: { id: data.lawyerId, name: 'Ada', surname: 'Av', barNumber: '5', lawyerRank: 'LAWYER' },
    }));
    (service as any).prisma = {
      case: { findFirst: jest.fn(async () => ({ id: 'case-1', tenantId: 'tenant-1' })) },
      $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
        sql.join('?').includes('FROM "Lawyer"') ? [{ id: 'law-1', isActive: true }] : []),
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
      lawyer: { findFirst: jest.fn(async () => ({ id: 'law-1', tenantId: 'tenant-1', lawyerRank: 'LAWYER', isActive: true })) },
      // WP-1d-5-9: addCaseLawyer count + doğrudan create (eski $transaction yok).
      caseLawyer: { findFirst: jest.fn(async () => null), count: jest.fn(async () => 0), create: txCreate },
    };
    (service as any).auditService = { log: auditLog, logInTransaction: async (_tx: any, input: any) => auditLog(input) };

    await (service as any).addCaseLawyer('tenant-1', 'case-1', { lawyerId: 'law-1', role: 'ASSIGNED' }, 'actor-1');

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        action: 'CREATE',
        entityType: 'CASE_LAWYER',
        entityId: 'cl-new',
        newValues: { lawyerId: 'law-1', role: 'ASSIGNED', isResponsible: false },
      }),
    );
  });
});

describe('ASSIGN-4c CaseService.removeCaseLawyer — CASE_LAWYER DELETE audit', () => {
  it('avukat çıkarılınca DELETE audit üretilir (oldValues: lawyerId/role/isResponsible)', async () => {
    const service = makeService();
    const auditLog = jest.fn(async (_input?: unknown) => undefined);
    (service as any).prisma = {
      case: { findFirst: jest.fn(async () => ({ id: 'case-1', tenantId: 'tenant-1' })) },
      caseLawyer: {
        findFirst: jest.fn(async () => ({
          id: 'cl-1',
          caseId: 'case-1',
          lawyerId: 'law-1',
          role: 'ASSIGNED',
          isResponsible: false,
          lawyer: { userId: null },
        })),
        // WP-1d-5-9: non-responsible silme doğrudan delete (eski $transaction/auto-promote yok).
        deleteMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    (service as any).prisma.$transaction = async (cb: any) => cb((service as any).prisma);
    (service as any).auditService = { log: auditLog, logInTransaction: async (_tx: any, input: any) => auditLog(input) };

    await (service as any).removeCaseLawyer('tenant-1', 'case-1', 'cl-1', 'actor-1');

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        action: 'DELETE',
        entityType: 'CASE_LAWYER',
        entityId: 'cl-1',
        oldValues: { lawyerId: 'law-1', role: 'ASSIGNED', isResponsible: false },
      }),
    );
  });
});

describe('ASSIGN-4c CaseService.batchUpdate — tenant guard + özet audit', () => {
  function setup(opts: { userFound?: any }) {
    const service = makeService();
    const auditLog = jest.fn(async () => undefined);
    const updateMany = jest.fn(async () => ({ count: 2 }));
    const userFindFirst = jest.fn(async () => ('userFound' in opts ? opts.userFound : { id: 'u1', tenantId: 'tenant-1' }));
    (service as any).prisma = withCaseOrderTransaction({
      user: { findFirst: userFindFirst },
      case: { updateMany },
      // lookup tabloları: updates yalnız sorumluPersonelId içerdiğinde validateLookupIds bunlara dokunmaz
    });
    (service as any).auditService = { log: auditLog };
    return { service, auditLog, updateMany, userFindFirst };
  }

  it('geçerli sorumluPersonelId → updateMany + tek özet CASE UPDATE audit', async () => {
    const { service, auditLog, updateMany } = setup({ userFound: { id: 'u1', tenantId: 'tenant-1' } });

    const res = await (service as any).batchUpdate('tenant-1', ['c1', 'c2'], { sorumluPersonelId: 'u1' });

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['c1', 'c2'] }, tenantId: 'tenant-1' } }),
    );
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'UPDATE',
        entityType: 'CASE',
        newValues: { caseIds: ['c1', 'c2'], updates: { sorumluPersonelId: 'u1' }, updatedCount: 2 },
        description: 'Toplu dosya güncellemesi',
      }),
    );
    expect(res).toEqual({ updatedCount: 2 });
  });

  it('başka tenant / olmayan sorumluPersonelId → BadRequest, updateMany YOK', async () => {
    const { service, updateMany } = setup({ userFound: null });

    await expect(
      (service as any).batchUpdate('tenant-1', ['c1'], { sorumluPersonelId: 'foreign' }),
    ).rejects.toThrow(BadRequestException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('sorumluPersonelId yoksa → user kontrolü YOK, updateMany + audit (mevcut davranış korunur)', async () => {
    const { service, auditLog, updateMany, userFindFirst } = setup({});

    await (service as any).batchUpdate('tenant-1', ['c1'], { riskId: null });

    expect(userFindFirst).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalled();
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'UPDATE', entityType: 'CASE' }));
  });
});
