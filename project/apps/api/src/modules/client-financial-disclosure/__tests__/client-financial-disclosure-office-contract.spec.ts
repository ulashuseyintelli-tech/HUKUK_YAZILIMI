/** @jest-environment node */
import { ClientFinancialDisclosureStatus } from '@prisma/client';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import {
  OFFICE_DISCLOSURE_FORBIDDEN_FIELDS,
  OFFICE_DISCLOSURE_STATUSES,
  OfficeDisclosureProjectionForbiddenError,
  OfficeDisclosureProjectionNotFoundError,
  assertOfficeDisclosureProjectionSafe,
} from '../client-financial-disclosure-office-contract';
import { ClientFinancialDisclosureOfficeService } from '../client-financial-disclosure-office-service';
import * as renderer from '../client-financial-disclosure-renderer';
import { evaluateDisclosureSourceState } from '../client-financial-disclosure-source';
import { syntheticPeople } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { fakeFinanceGrants } from '../../../../test/finance-access';

// F09 R03 PR-1: kaynak güncelliğinin kendisi bu saf testin konusu değil (sahte istemcide kaynak tabloları yok);
// gerçek okuma `client-financial-disclosure-source-gate.http.db-gated.integration.spec.ts` içinde gerçek
// PostgreSQL ile kanıtlanır. Burada yalnız ofis detayının bu sonucu nasıl taşıdığı doğrulanır.
jest.mock('../client-financial-disclosure-source', () => ({
  evaluateDisclosureSourceState: jest.fn(),
}));
const evaluateSource = evaluateDisclosureSourceState as jest.MockedFunction<typeof evaluateDisclosureSourceState>;

const T = 'tenant-a';
const U = 'user-a';
const C = 'client-a';
const K = 'case-a';
const CC = 'case-client-a';
const D = 'disclosure-a';
const V = 'version-a';

const partner = {
  id: U,
  isActive: true,
  tenantId: T,
  lawyer: { lawyerRank: 'PARTNER', canApproveOfficeActions: false },
};

const staff = {
  id: U,
  isActive: true,
  tenantId: T,
  lawyer: null,
};

function version(status: ClientFinancialDisclosureStatus = ClientFinancialDisclosureStatus.DRAFT) {
  const instant = new Date('2026-08-08T10:00:00.000Z');
  return {
    id: V,
    tenantId: T,
    disclosureId: D,
    version: 1,
    status,
    currency: 'TRY',
    totalCollected: '2500.75',
    clientNetAmount: '1750.50',
    officeApprovalRequestId: status === 'DRAFT' ? null : 'approval-a',
    officeApprovedAt: status === 'DRAFT' ? null : instant,
    officeApprovedById: status === 'DRAFT' ? null : U,
    contentApprovedAt: status === 'CONTENT_APPROVED' ? instant : null,
    contentApprovedById: status === 'CONTENT_APPROVED' ? 'content-approver' : null,
    sendRequestedAt:
      status === 'SEND_PENDING' || status === 'SEND_FAILED' || status === 'PUBLISHED'
        ? instant
        : null,
    providerMessageId: status === 'PUBLISHED' ? 'PROVIDER-SECRET-ID' : null,
    providerAcceptedAt: status === 'PUBLISHED' ? instant : null,
    sendFailureCode: status === 'SEND_FAILED' ? 'SMTP_RAW_FAILURE_CODE' : null,
    sendFailureDetail: status === 'SEND_FAILED' ? 'raw provider stack secret' : null,
    publishedAt: status === 'PUBLISHED' ? instant : null,
    supersedesVersionId: null,
    supersededAt: status === 'SUPERSEDED' ? instant : null,
    supersededByVersion: null,
    reversedAt: status === 'REVERSED' ? instant : null,
    correctionReason: null,
    cancelledAt: status === 'CANCELLED' ? instant : null,
    createdAt: instant,
    updatedAt: instant,
    lines: [
      { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '750.25', sortOrder: 1 },
      { type: 'CLIENT_PAYABLE', amount: '1750.50', sortOrder: 0 },
    ],
    disclosure: {
      id: D,
      currentVersionId: V,
      case: { id: K, fileNumber: 'OFFICE-42' },
      caseClient: {
        client: {
          displayName: 'Example Client',
          firstName: null,
          lastName: null,
          companyName: null,
          name: null,
        },
      },
    },
  };
}

function buildPrisma(overrides?: {
  actor?: typeof partner | typeof staff | null;
  client?: { id: string } | null;
  caseClients?: Array<{ id: string }>;
  versions?: ReturnType<typeof version>[];
}) {
  const actorResult =
    overrides && Object.prototype.hasOwnProperty.call(overrides, 'actor')
      ? overrides.actor
      : partner;
  const clientResult =
    overrides && Object.prototype.hasOwnProperty.call(overrides, 'client')
      ? overrides.client
      : { id: C };
  const prisma = {
    // `findUnique`: onay taraflarının kişi kartı (OFF/OD-11); burada kart yoktur, kişi eşitliği db-gated k1 spec'inde ölçülür.
    // Soru 51-B: mali yetki sahibi ofis onayını veren `U`, ikinci mali yetkili içerik onayını veren kişidir.
    permissionGrant: fakeFinanceGrants({ tenantId: T, manager: U, second: 'content-approver' }),
    user: { findFirst: jest.fn(async ({ where }: any) => (where.id === 'content-approver' ? { id: where.id } : actorResult)), findUnique: jest.fn(syntheticPeople(T)) },
    client: { findFirst: jest.fn().mockResolvedValue(clientResult) },
    caseClient: {
      findMany: jest.fn().mockResolvedValue(overrides?.caseClients ?? [{ id: CC }]),
    },
    clientFinancialDisclosureVersion: {
      findFirst: jest.fn().mockResolvedValue(overrides?.versions?.[0] ?? version()),
      findMany: jest.fn().mockResolvedValue(overrides?.versions ?? [version()]),
    },
    officeApprovalRequest: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'approval-a',
          targetRef: V,
          requesterUserId: 'requester-a',
          approverUserId: U,
          createdAt: new Date('2026-08-08T10:00:00.000Z'),
          decidedAt: new Date('2026-08-08T10:01:00.000Z'),
        },
      ]),
    },
    collectionDisposition: { findMany: jest.fn().mockResolvedValue([]) },
    case: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return prisma;
}

const originalWrite = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
const originalPublication = process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];

describe('CODEX-X1 PRE01 — office financial disclosure contract', () => {
  beforeEach(() => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    evaluateSource.mockReset();
    evaluateSource.mockResolvedValue('CURRENT');
  });

  afterAll(() => {
    if (originalWrite === undefined) delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    else process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = originalWrite;
    if (originalPublication === undefined) {
      delete process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];
    } else {
      process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = originalPublication;
    }
  });

  it('11 canonical statüyü exact taşır; SENT ve FAILED üretmez', () => {
    expect(OFFICE_DISCLOSURE_STATUSES).toEqual([
      'DRAFT',
      'OFFICE_APPROVAL_PENDING',
      'OFFICE_APPROVED',
      'CONTENT_APPROVAL_PENDING',
      'CONTENT_APPROVED',
      'SEND_PENDING',
      'SEND_FAILED',
      'PUBLISHED',
      'CANCELLED',
      'SUPERSEDED',
      'REVERSED',
    ]);
    expect(OFFICE_DISCLOSURE_STATUSES).not.toContain('SENT');
    expect(OFFICE_DISCLOSURE_STATUSES).not.toContain('FAILED');
    expect([...OFFICE_DISCLOSURE_STATUSES].sort()).toEqual(
      Object.values(ClientFinancialDisclosureStatus).sort(),
    );
  });

  it('recursive guard internal/provider/raw alanları ve broad entity spreadini reddeder', () => {
    for (const field of OFFICE_DISCLOSURE_FORBIDDEN_FIELDS) {
      expect(() => assertOfficeDisclosureProjectionSafe({ nested: { [field]: 'secret' } })).toThrow(
        OfficeDisclosureProjectionForbiddenError,
      );
    }
    expect(() =>
      assertOfficeDisclosureProjectionSafe({
        item: { provider: { sendFailureDetail: 'raw provider stack secret' } },
      }),
    ).toThrow(OfficeDisclosureProjectionForbiddenError);
  });

  it('KI-230 timeline projects only verified user attribution and never exposes actor identifiers', async () => {
    const prisma = buildPrisma({ versions: [version(ClientFinancialDisclosureStatus.PUBLISHED)] });
    const events = [
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED', actorType: 'USER', userId: 'recorded-publisher' },
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED', actorType: 'USER', userId: 'recorded-reverser' },
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_SUPERSEDED', actorType: 'USER', userId: 'recorded-replacer' },
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_SENT', actorType: 'SYSTEM', userId: null },
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED', actorType: 'SYSTEM', userId: null },
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED', actorType: 'SYSTEM', userId: null },
      { action: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED', actorType: 'USER', userId: null },
    ].map((event, i) => ({ ...event, createdAt: new Date(Date.UTC(2026, 10, 13, 12, 0, i)) }));
    prisma.auditLog.findMany.mockResolvedValue(events);
    const service = new ClientFinancialDisclosureOfficeService(prisma as any);

    const result = await service.getTimeline({ tenantId: T, actorUserId: U, clientId: C }, V);

    expect(result.events.filter(event => event.type === 'PUBLISHED').map(event => event.actor))
      .toEqual(['OFFICE_USER', 'SYSTEM']);
    expect(result.events.filter(event => event.type === 'REVERSED').map(event => event.actor))
      .toEqual(['OFFICE_USER', 'SYSTEM']);
    expect(result.events.find(event => event.type === 'SUPERSEDED')?.actor).toBe('OFFICE_USER');
    expect(result.events.find(event => event.type === 'PROVIDER_ACCEPTED')?.actor).toBe('SYSTEM');
    expect(result.events.find(event => event.type === 'SEND_FAILED')?.actor).toBe('SYSTEM');
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: { action: true, createdAt: true, actorType: true, userId: true },
    }));
    const serialized = JSON.stringify(result);
    for (const secret of ['recorded-publisher', 'recorded-reverser', 'recorded-replacer', 'userId', 'actorType']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('detail tenant+client+caseClient+case zincirini sorguda zorlar ve curated çıktı verir', async () => {
    const prisma = buildPrisma();
    const service = new ClientFinancialDisclosureOfficeService(prisma as any);
    const result = await service.getDetail(
      { tenantId: T, actorUserId: U, clientId: C, caseId: K },
      V,
    );

    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: U, tenantId: T, isActive: true } }),
    );
    expect(prisma.client.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: C, tenantId: T } }),
    );
    expect(prisma.caseClient.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clientId: C, case: { tenantId: T, id: K } },
      }),
    );
    expect(prisma.clientFinancialDisclosureVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: V,
          tenantId: T,
          disclosure: expect.objectContaining({
            tenantId: T,
            caseClientId: { in: [CC] },
            caseId: K,
            case: { tenantId: T },
          }),
        }),
      }),
    );
    expect(result.lines).toEqual([
      { type: 'CLIENT_PAYABLE', amount: '1750.50' },
      { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '750.25' },
    ]);
    expect(JSON.stringify(result)).not.toContain('PROVIDER-SECRET-ID');
    expect(JSON.stringify(result)).not.toContain('case-client-a');
    expect(() => assertOfficeDisclosureProjectionSafe(result)).not.toThrow();
  });

  it('preview X2 renderer outputunu aynen taşır ve kendi metnini üretmez', async () => {
    const prisma = buildPrisma();
    const renderSpy = jest.spyOn(renderer, 'renderClientFinancialDisclosure');
    const result = await new ClientFinancialDisclosureOfficeService(prisma as any).getPreview(
      { tenantId: T, actorUserId: U, clientId: C },
      V,
    );

    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      surface: 'OFFICE_PREVIEW',
      rendered: renderSpy.mock.results[0]?.value,
    });
    expect(result.rendered.contractVersion).toBe('ClientFinancialDisclosureRenderV1');
    expect(result.rendered.text).toContain('Büro dosya no: OFFICE-42');
    expect(JSON.stringify(result)).not.toContain(CC);
    expect(() => assertOfficeDisclosureProjectionSafe(result)).not.toThrow();
    renderSpy.mockRestore();
  });

  it('var olmayan, cross-tenant/client/case/version durumlarını aynı object-scope 404 ile kapatır', async () => {
    const missingClient = buildPrisma({ client: null });
    await expect(
      new ClientFinancialDisclosureOfficeService(missingClient as any).getList({
        tenantId: T,
        actorUserId: U,
        clientId: 'foreign-client',
      }),
    ).rejects.toBeInstanceOf(OfficeDisclosureProjectionNotFoundError);

    const missingCase = buildPrisma({ caseClients: [] });
    await expect(
      new ClientFinancialDisclosureOfficeService(missingCase as any).getList({
        tenantId: T,
        actorUserId: U,
        clientId: C,
        caseId: 'foreign-case',
      }),
    ).rejects.toBeInstanceOf(OfficeDisclosureProjectionNotFoundError);

    const missingVersion = buildPrisma();
    missingVersion.clientFinancialDisclosureVersion.findFirst.mockResolvedValueOnce(null);
    await expect(
      new ClientFinancialDisclosureOfficeService(missingVersion as any).getDetail(
        { tenantId: T, actorUserId: U, clientId: C },
        'foreign-version',
      ),
    ).rejects.toBeInstanceOf(OfficeDisclosureProjectionNotFoundError);

    const inactiveOrForeignActor = buildPrisma({ actor: null });
    await expect(
      new ClientFinancialDisclosureOfficeService(inactiveOrForeignActor as any).getList({
        tenantId: T,
        actorUserId: 'foreign-user',
        clientId: C,
      }),
    ).rejects.toBeInstanceOf(OfficeDisclosureProjectionForbiddenError);
  });

  it('staff final approval/yayın capability alamaz; canonical approver aynı durumda alır', async () => {
    const staffPrisma = buildPrisma({ actor: staff, versions: [version(ClientFinancialDisclosureStatus.CONTENT_APPROVED)] });
    const staffDetail = await new ClientFinancialDisclosureOfficeService(staffPrisma as any).getDetail(
      { tenantId: T, actorUserId: U, clientId: C },
      V,
    );
    expect(staffDetail.actions.canPublish).toBe(false);
    expect(staffDetail.actions.canCompleteOfficeApproval).toBe(false);
    expect(staffDetail.actions.canCompleteContentApproval).toBe(false);

    const partnerPrisma = buildPrisma({
      actor: partner,
      versions: [version(ClientFinancialDisclosureStatus.CONTENT_APPROVED)],
    });
    const partnerDetail = await new ClientFinancialDisclosureOfficeService(
      partnerPrisma as any,
    ).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
    expect(partnerDetail.actions.canPublish).toBe(true);
  });

  it('CL-Z04 correction capability requires preparation eligibility, write flag and an unclaimed published version', async () => {
    const read = async (actor: typeof partner | typeof staff, hasSuccessor = false) => {
      const row = version(ClientFinancialDisclosureStatus.PUBLISHED);
      const prisma = buildPrisma({ actor, versions: [{ ...row, supersededByVersion: hasSuccessor ? { id: 'next' } : null } as any] });
      return (await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V)).actions;
    };
    expect((await read(partner)).canCreateCorrection).toBe(true);
    expect((await read(staff)).canCreateCorrection).toBe(false);
    expect((await read(partner, true)).canCreateCorrection).toBe(false);
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
    expect((await read(partner)).canCreateCorrection).toBe(false);
  });

  it('F09 PR-3 iptal yeteneği: onaycı yeterliliği + yazım bayrağı + gönderimi sahiplenilmemiş açık sürüm; yayın bayrağına bağlı değil', async () => {
    const read = async (row: ReturnType<typeof version>, actor: typeof partner | typeof staff = partner) => {
      const prisma = buildPrisma({ actor, versions: [row] });
      return (await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V)).actions;
    };
    for (const status of ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED'] as const) {
      expect((await read(version(status))).canCancel).toBe(true);
      expect((await read(version(status), staff)).canCancel).toBe(false);
    }
    // Gönderim niyeti kalıcı, sahiplenme yok → iptal edilebilir; sahiplenilmiş → edilemez.
    expect((await read({ ...version('SEND_PENDING'), sendRequestedAt: null })).canCancel).toBe(true);
    expect((await read(version('SEND_PENDING'))).canCancel).toBe(false);
    // Sağlayıcı izi taşıyan satır, sahiplenme alanı boş olsa da iptal edilemez.
    expect((await read({ ...version('SEND_PENDING'), sendRequestedAt: null, providerMessageId: 'PROVIDER-SECRET-ID' })).canCancel).toBe(false);
    expect((await read({ ...version('SEND_PENDING'), sendRequestedAt: null, sendFailureCode: 'SMTP_RAW_FAILURE_CODE' })).canCancel).toBe(false);
    for (const status of ['SEND_FAILED', 'PUBLISHED', 'SUPERSEDED', 'REVERSED', 'CANCELLED'] as const) {
      expect((await read(version(status))).canCancel).toBe(false);
    }
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'false';
    expect((await read(version('OFFICE_APPROVED'))).canCancel).toBe(true);
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
    expect((await read(version('OFFICE_APPROVED'))).canCancel).toBe(false);
  });

  it('F09 PR-3 yeni bildirim yeteneği: hazırlama yeterliliği + kökün kapanmış SON sürümü + kökte açık / yayımlanmış sürüm yok', async () => {
    const read = async (
      row: ReturnType<typeof version>,
      siblings: Array<{ id: string; disclosureId: string; version: number; status: string }>,
      actor: typeof partner | typeof staff = partner,
    ) => {
      const prisma = buildPrisma({ actor, versions: [row] });
      prisma.clientFinancialDisclosureVersion.findMany.mockResolvedValue(siblings as any);
      const actions = (await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V)).actions;
      return { actions, prisma };
    };
    const self = (status: string, n = 1) => ({ id: V, disclosureId: D, version: n, status });
    const other = (status: string, n: number) => ({ id: `other-${n}`, disclosureId: D, version: n, status });

    for (const status of ['CANCELLED', 'REVERSED'] as const) {
      const only = await read(version(status), [self(status)]);
      expect(only.actions.canPrepareNew).toBe(true);
      // Kök durumu kiracı süzgeciyle ve yalnız bu kök için okunur.
      expect(only.prisma.clientFinancialDisclosureVersion.findMany).toHaveBeenCalledWith({
        where: { tenantId: T, disclosureId: { in: [D] } },
        select: { id: true, disclosureId: true, version: true, status: true },
      });
      expect((await read(version(status), [self(status)], staff)).actions.canPrepareNew).toBe(false);
      // Daha yeni bir sürüm varsa (açık, yayımlanmış ya da kapanmış) bu sürümden hazırlanmaz.
      for (const newer of ['DRAFT', 'SEND_PENDING', 'SEND_FAILED', 'PUBLISHED', 'CANCELLED']) {
        expect((await read(version(status), [self(status), other(newer, 2)])).actions.canPrepareNew).toBe(false);
      }
      // Kökte daha eski bir YAYIMLANMIŞ sürüm duruyorsa yol düzeltmedir, yeni bildirim değil.
      expect((await read(version(status), [other('PUBLISHED', 1), self(status, 2)])).actions.canPrepareNew).toBe(false);
      expect((await read(version(status), [other('SUPERSEDED', 1), self(status, 2)])).actions.canPrepareNew).toBe(true);
    }
    // Açık ya da yayımlanmış sürümde kök durumu hiç okunmaz ve yetenek kapalıdır.
    for (const status of ['DRAFT', 'CONTENT_APPROVED', 'SEND_PENDING', 'SEND_FAILED', 'PUBLISHED', 'SUPERSEDED'] as const) {
      const open = await read(version(status), [self(status)]);
      expect(open.actions.canPrepareNew).toBe(false);
      expect(open.prisma.clientFinancialDisclosureVersion.findMany).not.toHaveBeenCalled();
    }
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
    expect((await read(version('CANCELLED'), [self('CANCELLED')])).actions.canPrepareNew).toBe(false);
  });

  it('kanıtsız eski SEND_FAILED retry capability üretmez ve ham provider hata kodu/detayı sızdırmaz', async () => {
    const prisma = buildPrisma({ versions: [version(ClientFinancialDisclosureStatus.SEND_FAILED)] });
    const result = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail(
      { tenantId: T, actorUserId: U, clientId: C },
      V,
    );
    expect(result.actions.canRetryPublication).toBe(false);
    expect(result.delivery.state).toBe('RECONCILIATION_REQUIRED');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SMTP_RAW_FAILURE_CODE');
    expect(serialized).not.toContain('raw provider stack secret');
  });

  it('CL-R10 unknown acceptance fields do not expose an acceptance date', async () => {
    const row = { ...version(ClientFinancialDisclosureStatus.SEND_PENDING), providerMessageId: 'unproven', providerAcceptedAt: new Date('2026-08-08T10:00:00Z') };
    const prisma = buildPrisma({ versions: [row] });
    const detail = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
    expect(detail.delivery.state).toBe('RECONCILIATION_REQUIRED');
    expect(detail.delivery.providerAcceptedAt).toBeNull();
    expect(detail.actions.canRetryPublication).toBe(false);
    expect(detail.actions.canPublish).toBe(false);
  });

  it('CL-R10 fresh, never-claimed durable intent retains the existing first-send action', async () => {
    const row = { ...version(ClientFinancialDisclosureStatus.SEND_PENDING), sendRequestedAt: null };
    const prisma = buildPrisma({ versions: [row] });
    const detail = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
    expect(detail.delivery.state).toBe('PENDING');
    expect(detail.actions.canPublish).toBe(true);
    expect(detail.actions.canCancel).toBe(true);
    expect(detail.actions.canRetryPublication).toBe(false);
    // F09 K1: "hiç gönderilmedi" ile "bir kez denendi, sahiplenme serbest bırakıldı" ayrımı gönderim izlerinden okunur.
    expect(detail.sendClosure).toBeNull();
    expect(prisma.auditLog.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.findMany.mock.calls[0][0].where).toEqual({
      tenantId: T, entityType: 'ClientFinancialDisclosureVersion', entityId: V,
      action: { in: ['CLIENT_FINANCIAL_DISCLOSURE_SENT', 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED'] },
    });
  });

  it('F09 K1 kapatma bilgisi: onaycı yeterliliği + yazım bayrağı; yayın bayrağına bağlı değil; `actions` içinde yer almaz; kabul edilmiş gönderimde kapatma yok (K2)', async () => {
    const old = new Date('2026-08-08T10:00:00.000Z');
    const read = async (row: ReturnType<typeof version>, actor: typeof partner | typeof staff = partner) => {
      const prisma = buildPrisma({ actor, versions: [row] });
      return new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
    };
    for (const status of ['SEND_PENDING', 'SEND_FAILED'] as const) {
      const row = { ...version(status), sendRequestedAt: old };
      const open = await read(row);
      expect(open.sendClosure).toEqual({ state: 'AVAILABLE', canClose: true, availableAt: null, mayHaveReachedClient: true });
      expect(Object.keys(open.actions).some((name) => /close/i.test(name))).toBe(false);
      expect((await read(row, staff)).sendClosure).toMatchObject({ state: 'AVAILABLE', canClose: false });
      process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'false';
      expect((await read(row)).sendClosure?.canClose).toBe(true);
      process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
      expect((await read(row)).sendClosure?.canClose).toBe(false);
      process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
      process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    }
    const inFlight = await read({ ...version('SEND_PENDING'), sendRequestedAt: new Date() });
    expect(inFlight.sendClosure).toMatchObject({ state: 'SEND_IN_PROGRESS', canClose: false, availableAt: expect.any(String) });
    const accepted = await read({ ...version('SEND_PENDING'), sendRequestedAt: old, providerMessageId: 'PROVIDER-SECRET-ID', providerAcceptedAt: old });
    expect(accepted.sendClosure).toEqual({ state: 'PROVIDER_ACCEPTED', canClose: false, availableAt: null, mayHaveReachedClient: true });
    for (const status of ['DRAFT', 'CONTENT_APPROVED', 'PUBLISHED', 'SUPERSEDED', 'REVERSED', 'CANCELLED'] as const) {
      expect((await read(version(status))).sendClosure).toBeNull();
    }
  });

  it('F09 K1 kapatılan gönderim iptalden ayrı görünür: liste, geçmiş, detay ve çizelge; gerekçe yüzeye çıkmaz; kapatma kaydı yalnız kapanmış sürüm için ve kiracı süzgeciyle okunur', async () => {
    const closure = { entityId: V, action: 'CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED', actorType: 'USER', userId: 'closing-user',
      createdAt: new Date('2026-08-09T10:00:00.000Z'), metadata: { reason: 'GİZLİ GEREKÇE', mayHaveReachedClient: false } };
    const scope = { tenantId: T, actorUserId: U, clientId: C };
    const build = (row: ReturnType<typeof version>, audits: unknown[]) => {
      const prisma = buildPrisma({ versions: [row] });
      prisma.auditLog.findMany.mockResolvedValue(audits as any);
      return { prisma, service: new ClientFinancialDisclosureOfficeService(prisma as any) };
    };

    const closed = build(version('CANCELLED'), [closure]);
    const list = await closed.service.getList(scope);
    expect(closed.prisma.auditLog.findMany).toHaveBeenCalledWith({
      where: { tenantId: T, entityType: 'ClientFinancialDisclosureVersion', entityId: { in: [V] }, action: 'CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED' },
      select: { entityId: true, metadata: true },
    });
    const history = await closed.service.getHistory(scope, D);
    const detail = await closed.service.getDetail(scope, V);
    const timeline = await closed.service.getTimeline(scope, V);
    expect(list.items[0].sendClosed).toBe(true);
    expect(history.items[0].sendClosed).toBe(true);
    expect(detail).toMatchObject({
      sendClosed: true, delivery: { state: 'SEND_CLOSED' },
      sendClosure: { state: 'CLOSED', canClose: false, availableAt: null, mayHaveReachedClient: false },
    });
    expect(timeline.events.filter((event) => event.type === 'SEND_CLOSED').map((event) => event.actor)).toEqual(['OFFICE_USER']);
    expect(timeline.events.some((event) => event.type === 'CANCELLED')).toBe(false);
    for (const surface of [list, history, detail, timeline]) {
      expect(JSON.stringify(surface)).not.toContain('GİZLİ');
      expect(JSON.stringify(surface)).not.toContain('closing-user');
    }

    // Kapatma kaydı olmayan iptal bugünkü gibi görünür; açık sürümde kapatma kaydı hiç aranmaz.
    const cancelled = build(version('CANCELLED'), []);
    expect((await cancelled.service.getList(scope)).items[0]).not.toHaveProperty('sendClosed');
    expect(await cancelled.service.getDetail(scope, V)).toMatchObject({ delivery: { state: 'NOT_REQUESTED' }, sendClosure: null });
    expect((await cancelled.service.getTimeline(scope, V)).events.some((event) => event.type === 'CANCELLED')).toBe(true);
    const draft = build(version('DRAFT'), []);
    await draft.service.getList(scope);
    expect(draft.prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('F09 Y-37 teslimi doğrulanamayan başarısız gönderim liste, geçmiş, detay ve hazırlama kaynağında ayrılır; kanıtlı ret ayrılmaz; yeniden gönderme koruması değişmez', async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    const scope = { tenantId: T, actorUserId: U, clientId: C };
    const read = async (row: ReturnType<typeof version>, outcome: string | null) => {
      const prisma = buildPrisma({ versions: [row] });
      prisma.auditLog.findMany.mockResolvedValue((outcome === null ? [] : [{ tenantId: T, entityId: V, action: 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED',
        metadata: { disclosureId: D, version: 1, sendRequestedAt: row.sendRequestedAt!.toISOString(), provider: 'smtp', deliveryOutcome: outcome, failureCode: row.sendFailureCode } }]) as any);
      prisma.collectionDisposition.findMany.mockResolvedValue([{ id: 'disposition-a', postedAt: new Date('2026-08-08T08:00:00.000Z'), currency: 'TRY',
        totalAmount: '2500.75', caseId: K, clientFinancialDisclosures: [{ id: D, currentVersionId: V, currentVersion: row }] }] as any);
      prisma.case.findMany.mockResolvedValue([{ id: K, fileNumber: 'OFFICE-42' }] as any);
      const service = new ClientFinancialDisclosureOfficeService(prisma as any);
      const detail = await service.getDetail(scope, V);
      const sources = await service.getPreparationSources(scope);
      expect(JSON.stringify(sources)).not.toContain('raw provider stack secret');
      return { detail, marks: [(await service.getList(scope)).items[0], (await service.getHistory(scope, D)).items[0], detail, sources.items[0].existingDisclosure!]
        .map((item) => (item as { deliveryUnverified?: true }).deliveryUnverified) };
    };
    for (const outcome of [null, 'INDETERMINATE']) {
      const { detail, marks } = await read(version('SEND_FAILED'), outcome);
      expect(marks).toEqual([true, true, true, true]);
      expect(detail).toMatchObject({ status: 'SEND_FAILED', delivery: { state: 'RECONCILIATION_REQUIRED' }, actions: { canRetryPublication: false, canPublish: false } });
    }
    const rejected = await read(version('SEND_FAILED'), 'REJECTED');
    expect(rejected.marks).toEqual([undefined, undefined, undefined, undefined]);
    expect(rejected.detail).not.toHaveProperty('deliveryUnverified');
    expect(rejected.detail).toMatchObject({ delivery: { state: 'FAILED_RETRY_AVAILABLE' }, actions: { canRetryPublication: true } });
    for (const status of ['DRAFT', 'SEND_PENDING', 'PUBLISHED', 'CANCELLED'] as const) {
      expect([status, (await read(version(status), null)).marks]).toEqual([status, [undefined, undefined, undefined, undefined]]);
    }
  });

  it('F09 K5 tutar karşılaştırması: önceki sürüm aynı kiracı ve kökte okunur; görünen herhangi bir tutar farkı uyarıyı kapatır; önceki sürüm okunamazsa "değişmedi" denmez', async () => {
    const correction = { ...version('CONTENT_APPROVAL_PENDING'), supersedesVersionId: 'version-previous' };
    const base = { currency: 'TRY', totalCollected: '2500.75', clientNetAmount: '1750.50', lines: correction.lines };
    const read = async (row: object, previous: object | null) => {
      const prisma = buildPrisma({ versions: [row as ReturnType<typeof version>] });
      prisma.clientFinancialDisclosureVersion.findFirst.mockResolvedValueOnce(row as any).mockResolvedValueOnce(previous as any);
      const detail = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
      return { unchanged: detail.correctionAmountsUnchanged, calls: prisma.clientFinancialDisclosureVersion.findFirst.mock.calls };
    };
    const [payable, fee] = [{ type: 'CLIENT_PAYABLE', amount: '1750.5' }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '750.25' }];
    const same = await read(correction, { ...base, lines: [payable, fee] });
    expect(same.unchanged).toBe(true); // Kalem sırası ve sayı yazımı ("1750.5") fark sayılmaz.
    expect(same.calls[1][0].where).toEqual({ id: 'version-previous', tenantId: T, disclosureId: D });
    for (const difference of [
      { currency: 'USD' },
      { totalCollected: '2500.76' },
      { clientNetAmount: '1750.51' },
      { lines: [payable, { ...fee, amount: '750.26' }] },
      { lines: [payable, { ...fee, type: 'FIRM_EXPENSE_REIMBURSEMENT' }] },
      { lines: [payable] },
    ]) {
      expect([difference, (await read(correction, { ...base, ...difference })).unchanged]).toEqual([difference, false]);
    }
    expect((await read(correction, null)).unchanged).toBeNull();
    // Düzeltme olmayan ya da yayımlanmış sürümde önceki sürüm hiç okunmaz.
    for (const row of [version('DRAFT'), { ...version('PUBLISHED'), supersedesVersionId: 'version-previous' }]) {
      const { unchanged, calls } = await read(row, base);
      expect([unchanged, calls.length]).toEqual([null, 1]);
    }
  });

  it('CL-R10 preserves historical accepted dates for already published superseded versions', async () => {
    const row = { ...version(ClientFinancialDisclosureStatus.PUBLISHED), status: ClientFinancialDisclosureStatus.SUPERSEDED };
    const prisma = buildPrisma({ versions: [row] });
    const detail = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
    expect(detail.delivery.state).toBe('PROVIDER_ACCEPTED');
    expect(detail.delivery.providerAcceptedAt).toBe(row.providerAcceptedAt!.toISOString());
    expect(detail.delivery.publishedAt).toBe(row.publishedAt!.toISOString());
    expect(detail.actions.canRetryPublication).toBe(false);
  });

  it('preparation yüzeyi yalnız POSTED/SINGLE_CASE_CLIENT sorgular ve ham kaynak ID döndürmez', async () => {
    const prisma = buildPrisma();
    prisma.collectionDisposition.findMany.mockResolvedValueOnce([
      {
        id: 'internal-disposition-secret',
        postedAt: new Date('2026-08-08T08:00:00.000Z'),
        currency: 'TRY',
        totalAmount: '2500.75',
        caseId: K,
        clientFinancialDisclosures: [
          {
            id: D,
            currentVersionId: V,
            currentVersion: { id: V, status: ClientFinancialDisclosureStatus.DRAFT },
          },
        ],
      },
    ]);
    prisma.case.findMany.mockResolvedValueOnce([
      { id: K, fileNumber: 'OFFICE-42' },
    ]);
    const result = await new ClientFinancialDisclosureOfficeService(
      prisma as any,
    ).getPreparationSources({ tenantId: T, actorUserId: U, clientId: C });

    expect(prisma.collectionDisposition.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: T,
          status: 'POSTED',
          beneficiaryScope: 'SINGLE_CASE_CLIENT',
          caseClientId: { in: [CC] },
        }),
      }),
    );
    expect(result.items[0]?.existingDisclosure).toEqual({
      disclosureId: D,
      currentVersionId: V,
      status: 'DRAFT',
    });
    expect(result.items[0]?.preparationReference).toHaveLength(43);
    expect(JSON.stringify(result)).not.toContain('internal-disposition-secret');
  });

  it('current-effective liste ve ayrı history yüzeyi birleşmez', async () => {
    const current = version(ClientFinancialDisclosureStatus.PUBLISHED);
    const old = {
      ...version(ClientFinancialDisclosureStatus.SUPERSEDED),
      id: 'version-old',
      version: 0,
    };
    const prisma = buildPrisma({ versions: [current, old] });
    const service = new ClientFinancialDisclosureOfficeService(prisma as any);
    const list = await service.getList({ tenantId: T, actorUserId: U, clientId: C });
    const history = await service.getHistory(
      { tenantId: T, actorUserId: U, clientId: C },
      D,
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.versionId).toBe(V);
    expect(list.items[0]?.isCurrentEffective).toBe(true);
    expect(history.surface).toBe('OFFICE_HISTORY');
    expect(history.items.map((item) => item.versionId)).toEqual([V, 'version-old']);
    expect(history.currentEffectiveVersionId).toBe(V);
  });

  it('F09 PR-1 tercih 5: detay kaynak durumunu okuma anında, kiracı kapsamıyla türetir ve yüzeye yalnız sonucu taşır', async () => {
    for (const status of [ClientFinancialDisclosureStatus.DRAFT, ClientFinancialDisclosureStatus.PUBLISHED]) {
      for (const state of ['CURRENT', 'CHANGED'] as const) {
        evaluateSource.mockReset();
        evaluateSource.mockResolvedValue(state);
        const prisma = buildPrisma({ versions: [version(status)] });
        const detail = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail(
          { tenantId: T, actorUserId: U, clientId: C },
          V,
        );
        expect(detail.sourceStatus).toBe(state);
        expect(evaluateSource).toHaveBeenCalledTimes(1);
        expect(evaluateSource).toHaveBeenCalledWith(prisma, { tenantId: T, disclosureVersionId: V });
        expect(() => assertOfficeDisclosureProjectionSafe(detail)).not.toThrow();
      }
    }
  });

  it('F09 PR-1 tercih 5: kapanmış sürümde kaynak okunmaz; liste ve geçmiş yüzeyi kaynak alanı taşımaz', async () => {
    for (const status of [
      ClientFinancialDisclosureStatus.SUPERSEDED,
      ClientFinancialDisclosureStatus.REVERSED,
      ClientFinancialDisclosureStatus.CANCELLED,
    ]) {
      const prisma = buildPrisma({ versions: [version(status)] });
      const detail = await new ClientFinancialDisclosureOfficeService(prisma as any).getDetail(
        { tenantId: T, actorUserId: U, clientId: C },
        V,
      );
      expect(detail.sourceStatus).toBeNull();
    }
    expect(evaluateSource).not.toHaveBeenCalled();

    const service = new ClientFinancialDisclosureOfficeService(buildPrisma() as any);
    const list = await service.getList({ tenantId: T, actorUserId: U, clientId: C });
    const history = await service.getHistory({ tenantId: T, actorUserId: U, clientId: C }, D);
    expect(JSON.stringify([list, history])).not.toContain('sourceStatus');
    expect(evaluateSource).not.toHaveBeenCalled();
  });

  it('F09 PR-1 tercih 5: kapsam dışı sürümde kaynak okunmaz; altyapı hatası "kaynak değişti" diye gösterilmez', async () => {
    const outOfScope = buildPrisma({ caseClients: [] });
    await expect(
      new ClientFinancialDisclosureOfficeService(outOfScope as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V),
    ).rejects.toBeInstanceOf(OfficeDisclosureProjectionNotFoundError);
    expect(evaluateSource).not.toHaveBeenCalled();

    evaluateSource.mockRejectedValue(new Error('synthetic connection failure'));
    await expect(
      new ClientFinancialDisclosureOfficeService(buildPrisma() as any).getDetail({ tenantId: T, actorUserId: U, clientId: C }, V),
    ).rejects.toThrow('synthetic connection failure');
  });

  it('salt-okunur projeksiyon duplicate send veya lifecycle mutation çağrısı üretmez', async () => {
    const prisma = buildPrisma({ versions: [version(ClientFinancialDisclosureStatus.SEND_FAILED)] });
    const service = new ClientFinancialDisclosureOfficeService(prisma as any);
    await service.getDetail({ tenantId: T, actorUserId: U, clientId: C }, V);
    expect((prisma as Record<string, unknown>).$transaction).toBeUndefined();
    expect(Object.keys(prisma)).not.toContain('clientFinancialDisclosurePublication');
  });
});
