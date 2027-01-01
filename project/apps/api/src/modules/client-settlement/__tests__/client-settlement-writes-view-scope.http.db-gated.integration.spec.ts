// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, expectHiddenResponse, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import { CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG } from '../../client-financial-disclosure/client-financial-disclosure-activation';
import {
  appointWorldFinanceAuthority, cleanupRemainingWorld, createRemainingWorld, createWorldUser, D, grantWorldFinance, offsetDto, RemainingWorld,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ClientSettlementModule } from '../client-settlement.module';

/**
 * K-EK-09 — müvekkil hesabı modülünün YAZMA uçları dosya kapsamı + işlem yetkisi ister.
 *
 * Gerçek HTTP (ClientSettlementModule) + tek kullanımlık PostgreSQL. Dosya görünüm bayrağı açıkken:
 *  - kapsam dışı istek (işlem yetkisi tam olsa bile) var olmayan kayıtla AYNI 404 yanıtını alır, hiçbir satır yazmaz (K-EK-08),
 *  - dosyayı görmek işlem yetkisi vermez: kapsam içi yetkisiz kullanıcı ve görüntüleyici (VIEWER) hesap bugünkü 403'ü alır,
 *  - kapsam içi yetkili kullanıcının işlemi bugünkü gibi tamamlanır.
 * Bayrak kapalıyken kapsam aranmaz; bugünkü davranış sürer. Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Client settlement write scope requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

type Target = { path: string; body: object };
interface Write {
  /** Var olmayan kaydın 404 iletisi. */
  notFound: string;
  /** Gövdesi müvekkili adıyla veren uç: başka büronun yöneticisi dosyadan önce mali izinde durur (soru 17-B). */
  namesClient?: true;
  /** İşlemin girdisini kurar (bayrak kapalıyken, gerçek uçlarla): gerçek hedef + aynı isteğin var olmayan kayda giden hâli. */
  arrange: () => Promise<{ real: Target; missing: Target }>;
}

describeDb('K-EK-09 — müvekkil hesabı yazma uçlarında dosya kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const flag = scopeFlag();
  const disclosureWrite = scopeFlag(CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  /** Dosyayı gören iki yönetici ortak: hazırlayan (w.adminId) ve ikinci göz. */
  let approverId: string;
  /** İşlem yetkisi tam (yönetici ortak) ama dosyayla ilişkisi yok. */
  let outsiderId: string;
  /** Dosyayı görür, mali işlem yetkisi yok. */
  let staffId: string;
  /** Görüntüleyici (VIEWER) hesap: dosyanın yönetici ortak avukatına bağlı, yani dosyayı görür. */
  let viewerId: string;
  /** İkinci dosya: w.adminId ve ikinci göz görmez. */
  let hidden: { caseId: string; caseClientId: string; expenseRequestId: string };
  const http = scopeHttp(() => app);
  const nf = (message: string) => ({ statusCode: 404, message, error: 'Not Found' });
  const MISSING = 'var-olmayan-kayit';

  /** `tckn`: onay kararı iki tarafın da kimliği kanıtlı kişi olmasını ister (B03-b); numaralar üretilmiştir. */
  const mkPartner = async (tenantId: string, userId: string, key: string, tckn?: string) =>
    (await db.lawyer.create({ data: { tenantId, userId, name: 'Synthetic', surname: key, lawyerRank: 'PARTNER', tckn } })).id;
  /** Müvekkil + kayda geçmiş 5.000 TL ödenecek + onaylı 1.000 TL masraf taşıyan ek dosya. */
  const mkHiddenCase = async () => {
    const caseId = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `GIZLI-${w.suffix}`, clientId: w.clientId, currency: 'TRY' } })).id;
    const caseClientId = (await db.caseClient.create({ data: { caseId, clientId: w.clientId, role: 'ALACAKLI' } })).id;
    await mkDisposition({ caseId, caseClientId, amount: 5000, status: 'POSTED', postedById: w.adminId, postedAt: new Date() }, true);
    const expenseRequestId = (
      await db.expenseRequest.create({
        data: { tenantId: w.tenantId, caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(1000), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED' } as never,
      })
    ).id;
    return { caseId, caseClientId, expenseRequestId };
  };
  const mkDisposition = async (over: { caseId?: string; caseClientId?: string; amount?: number; [k: string]: unknown } = {}, payable = false) => {
    const { amount = 500, caseId = w.caseId, caseClientId = w.caseClientId, ...data } = over;
    const collectionId = (
      await db.collection.create({
        data: {
          tenantId: w.tenantId, caseId, idempotencyKey: `kek09-${randomUUID()}`, amount: D(amount), currency: 'TRY', type: 'TAHSILAT',
          channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: w.adminId,
        } as never,
      })
    ).id;
    const dispositionId = (
      await db.collectionDisposition.create({
        data: {
          tenantId: w.tenantId, caseId, collectionId, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId, status: 'HELD_PENDING_DISTRIBUTION',
          totalAmount: D(amount), currency: 'TRY', createdById: w.adminId, ...data,
        } as never,
      })
    ).id;
    if (payable) await db.collectionDispositionLine.create({ data: { dispositionId, type: 'CLIENT_PAYABLE', amount: D(amount), caseClientId } as never });
    return dispositionId;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ClientSettlementModule]);
  });
  afterAll(async () => {
    flag.restore();
    disclosureWrite.restore();
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    flag.off();
    disclosureWrite.off();
    w = await createRemainingWorld(db);
    approverId = await createWorldUser(db, w, 'approver');
    outsiderId = await createWorldUser(db, w, 'outsider');
    staffId = await createWorldUser(db, w, 'staff');
    viewerId = await createWorldUser(db, w, 'viewer', 'VIEWER');
    const preparer = await db.lawyer.update({ where: { userId: w.adminId }, data: { tckn: '10000000146' }, select: { id: true } });
    const approver = await mkPartner(w.tenantId, approverId, 'Approver', '20000000046');
    const viewer = await mkPartner(w.tenantId, viewerId, 'Viewer');
    await mkPartner(w.tenantId, outsiderId, 'Outsider', '30000000014');
    for (const lawyerId of [preparer.id, approver, viewer]) await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId } });
    const staff = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: staffId, firstName: 'Synthetic', lastName: 'Staff', staffType: 'DIGER' } });
    await db.caseStaff.create({ data: { caseId: w.caseId, staffMemberId: staff.id, roleOnCase: 'KONTROL', canView: true } });
    // Başka büronun yöneticisi: kendi bürosunda yönetici ortak ve büro geneli dosya görme iznine sahip.
    await mkPartner(w.foreignTenantId, w.foreignAdminId, 'Foreign');
    await db.permissionGrant.create({ data: { tenantId: w.foreignTenantId, subjectUserId: w.foreignAdminId, permissionKey: CASE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } });
    hidden = await mkHiddenCase();
    // Soru 17-B: müvekkilin mali izni bütün kişilerde vardır; ölçülen retler dosya kapsamının ve işlem yetkisinindir. Soru 51-B: iki onay hakkı sahibi.
    await grantWorldFinance(db, w, w.adminId, approverId, outsiderId, staffId, viewerId);
    await appointWorldFinanceAuthority(db, w, approverId);
  });
  afterEach(async () => {
    flag.off();
    const tenantId = w.tenantId;
    await db.clientFinancialDisclosureLine.deleteMany({ where: { tenantId } });
    await db.clientFinancialDisclosure.updateMany({ where: { tenantId }, data: { currentVersionId: null } });
    await db.clientFinancialDisclosureVersion.deleteMany({ where: { tenantId } });
    await db.clientFinancialDisclosure.deleteMany({ where: { tenantId } });
    await db.clientPayoutManualReversal.deleteMany({ where: { tenantId } });
    await db.clientPayoutAllocation.deleteMany({ where: { tenantId } });
    await db.clientPayout.deleteMany({ where: { tenantId } });
    await db.caseFeeAgreement.deleteMany({ where: { tenantId } });
    await db.caseStaff.deleteMany({ where: { case: { tenantId } } });
    await db.caseLawyer.deleteMany({ where: { case: { tenantId } } });
    await db.staffMember.deleteMany({ where: { tenantId } });
    await db.permissionGrant.deleteMany({ where: { tenantId: w.foreignTenantId } });
    await db.lawyer.deleteMany({ where: { tenantId: w.foreignTenantId } });
    await cleanupRemainingWorld(db, w);
    expect(await db.tenant.count({ where: { id: { in: [tenantId, w.foreignTenantId] } } })).toBe(0); // sentetik büro geride kalmadı
  });

  /** Büronun bu modülce yazılabilen bütün satırları (içerikleriyle) + denetim kaydı sayısı. */
  const rows = async () => {
    const where = { tenantId: { in: [w.tenantId, w.foreignTenantId] } };
    const all = { where, orderBy: { id: 'asc' } } as const;
    return JSON.parse(
      JSON.stringify({
        dispositions: await db.collectionDisposition.findMany(all),
        lines: await db.collectionDispositionLine.findMany({ where: { disposition: where }, orderBy: { id: 'asc' } }),
        applications: await db.collectionDispositionExpenseApplication.findMany(all),
        approvals: await db.officeApprovalRequest.findMany(all),
        offsets: await db.clientOffset.findMany(all),
        payouts: await db.clientPayout.findMany(all),
        allocations: await db.clientPayoutAllocation.findMany(all),
        reversals: await db.clientPayoutManualReversal.findMany(all),
        agreements: await db.caseFeeAgreement.findMany(all),
        disclosures: await db.clientFinancialDisclosure.findMany(all),
        versions: await db.clientFinancialDisclosureVersion.findMany(all),
        versionLines: await db.clientFinancialDisclosureLine.findMany(all),
        ledger: await db.balanceLedger.findMany(all),
        journals: await db.accountingJournalEntry.findMany(all),
        expenses: await db.expenseRequest.findMany(all),
        auditLog: await db.auditLog.count({ where }),
      }),
    ) as Record<string, unknown>;
  };

  /** Hazırlık adımı: bayrak kapalıyken gerçek uçla yapılır, başarısızlığı testi durdurur. */
  const prepare = async (actor: string, path: string, body: object = {}) => {
    const res = await http.post(actor, path, body);
    if (res.status !== 201) throw new Error(`Hazırlık adımı ${res.status} döndü: ${path} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const payoutDto = (over: Record<string, unknown> = {}) => ({
    caseId: w.caseId, caseClientId: w.caseClientId, amount: '400', currency: 'TRY', idempotencyKey: `odeme-${w.suffix}`, ...over,
  });
  const agreementDto = (caseClientId: string) => ({ caseClientId, feeType: 'FLAT_AMOUNT', flatAmount: '100.00' });
  const recommended = async () => {
    const id = await mkDisposition();
    await prepare(w.adminId, `/collection-dispositions/${id}/recommend`, { lines: [{ type: 'CLIENT_PAYABLE', amount: '500' }] });
    return id;
  };
  const approvedPayout = async (over: Record<string, unknown> = {}) => {
    const id = (await prepare(w.adminId, '/client-payouts/request', payoutDto(over))).data.approvalRequestId as string;
    await prepare(approverId, `/office-approvals/${id}/approve`);
    return id;
  };
  const byId = (id: string, path: (id: string) => string, body: object = {}) => ({ real: { path: path(id), body }, missing: { path: path(MISSING), body } });

  const WRITES: Array<[string, Write]> = [
    ['POST /collection-dispositions/:id/recommend', {
      notFound: 'Dağıtım kaydı bulunamadı',
      arrange: async () => byId(await mkDisposition(), (id) => `/collection-dispositions/${id}/recommend`, { lines: [{ type: 'CLIENT_PAYABLE', amount: '500' }] }),
    }],
    ['POST /collection-dispositions/:id/approve', {
      notFound: 'Dağıtım kaydı bulunamadı',
      arrange: async () => byId(await recommended(), (id) => `/collection-dispositions/${id}/approve`),
    }],
    ['POST /collection-dispositions/:id/post', {
      notFound: 'Dağıtım kaydı bulunamadı',
      arrange: async () => {
        const id = await recommended();
        await prepare(approverId, `/collection-dispositions/${id}/approve`);
        return byId(id, (x) => `/collection-dispositions/${x}/post`);
      },
    }],
    ['POST /collection-dispositions/:id/financial-disclosure', {
      notFound: 'Dağıtım kaydı bulunamadı',
      arrange: async () => {
        disclosureWrite.on();
        const posted = await db.collectionDisposition.findFirstOrThrow({ where: { tenantId: w.tenantId, caseId: w.caseId, status: 'POSTED' }, select: { id: true } });
        return byId(posted.id, (id) => `/collection-dispositions/${id}/financial-disclosure`);
      },
    }],
    ['POST /client-offsets', {
      notFound: 'Dosya bulunamadı', namesClient: true,
      arrange: async () => ({
        real: { path: '/client-offsets', body: offsetDto(w, 100, 'mahsup') },
        missing: { path: '/client-offsets', body: { ...offsetDto(w, 100, 'mahsup-yok'), payableCaseId: MISSING, expenseCaseId: MISSING } },
      }),
    }],
    ['POST /client-offsets/:offsetId/reverse', {
      notFound: 'Mahsup kaydı bulunamadı',
      arrange: async () => {
        const { offsetId } = await prepare(w.adminId, '/client-offsets', offsetDto(w, 100, 'iptal-edilecek'));
        return byId(offsetId, (id) => `/client-offsets/${id}/reverse`, { reason: 'Sentetik mahsup iptali', idempotencyKey: `iptal-${w.suffix}` });
      },
    }],
    // Owner kararı 27.12.2026, soru 51-B: ödeme TALEBİNİ de yalnız ortak / yönetici avukat açar.
    ['POST /client-payouts', {
      notFound: 'Dosya bulunamadı', 
      arrange: async () => ({ real: { path: '/client-payouts', body: payoutDto() }, missing: { path: '/client-payouts', body: payoutDto({ caseId: MISSING }) } }),
    }],
    ['POST /client-payouts/request', {
      notFound: 'Dosya bulunamadı', 
      arrange: async () => ({ real: { path: '/client-payouts/request', body: payoutDto() }, missing: { path: '/client-payouts/request', body: payoutDto({ caseId: MISSING }) } }),
    }],
    ['POST /client-payouts/:approvalRequestId/finalize', {
      notFound: 'Dosya bulunamadı',
      arrange: async () => {
        const id = await approvedPayout();
        return { real: { path: `/client-payouts/${id}/finalize`, body: payoutDto() }, missing: { path: `/client-payouts/${MISSING}/finalize`, body: payoutDto({ caseId: MISSING }) } };
      },
    }],
    ['POST /client-payout-manual-reversals/:id/close', {
      notFound: 'Manual reversal workflow bulunamadi',
      arrange: async () => {
        const payout = await db.clientPayout.create({
          data: { tenantId: w.tenantId, caseId: w.caseId, caseClientId: w.caseClientId, amount: D(75), currency: 'TRY', idempotencyKey: `kek09-iade-${w.suffix}`, paidById: w.adminId, status: 'RECORDED' } as never,
        });
        const evidence = await db.caseDocument.create({ data: { caseId: w.caseId, documentType: 'OTHER', title: 'Sentetik iade dekontu' } });
        const row = await db.clientPayoutManualReversal.create({
          data: { tenantId: w.tenantId, caseId: w.caseId, caseClientId: w.caseClientId, amount: D(75), currency: 'TRY', dedupeKey: `kek09-${w.suffix}`, clientPayoutId: payout.id } as never,
        });
        return byId(row.id, (id) => `/client-payout-manual-reversals/${id}/close`, { closureMethod: 'REFUND', evidenceRef: evidence.id });
      },
    }],
    ['POST /case-fee-agreements', {
      notFound: 'Dosya bulunamadı',
      arrange: async () => ({
        real: { path: '/case-fee-agreements', body: agreementDto(w.caseClientId) },
        missing: { path: '/case-fee-agreements', body: agreementDto(MISSING) },
      }),
    }],
    ['POST /case-fee-agreements/:agreementId', {
      notFound: 'Ücret sözleşmesi bulunamadı',
      arrange: async () => {
        const { id } = await prepare(w.adminId, '/case-fee-agreements', agreementDto(w.caseClientId));
        return byId(id, (x) => `/case-fee-agreements/${x}`, { feeType: 'FLAT_AMOUNT', flatAmount: '250.00' });
      },
    }],
    ['POST /case-fee-agreements/:agreementId/terminate', {
      notFound: 'Ücret sözleşmesi bulunamadı',
      arrange: async () => {
        const { id } = await prepare(w.adminId, '/case-fee-agreements', agreementDto(w.caseClientId));
        return byId(id, (x) => `/case-fee-agreements/${x}/terminate`);
      },
    }],
  ];

  describe('bayrak açık', () => {
    it.each(WRITES)('%s: kapsam dışı yönetici ortak ve başka büronun yöneticisi, var olmayan kayıtla aynı 404 yanıtını alır; hiçbir satır yazılmaz', async (_route, write) => {
      const { real, missing } = await write.arrange();
      const before = await rows();
      flag.on();
      for (const actor of [outsiderId, w.foreignAdminId]) {
        if (write.namesClient && actor === w.foreignAdminId) {
          const [absent, other] = [await http.post(actor, missing.path, missing.body), await http.post(actor, real.path, real.body)];
          expect([absent.status, absent.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
          expect([other.status, other.body]).toEqual([absent.status, absent.body]);
          continue;
        }
        expectHiddenResponse(await http.post(actor, missing.path, missing.body), nf(write.notFound), []);
        expectHiddenResponse(await http.post(actor, real.path, real.body), nf(write.notFound), [w.caseId, w.caseClientId, `F07P1-${w.suffix}`]);
      }
      expect(await rows()).toEqual(before);
    });

    it.each(WRITES)('%s: dosyayı görmek işlem yetkisi vermez; kapsam içi yetkili kullanıcının işlemi tamamlanır', async (_route, write) => {
      const { real } = await write.arrange();
      const before = await rows();
      flag.on();
      const viewer = await http.post(viewerId, real.path, real.body);
      expect([viewer.status, viewer.body.code]).toEqual([403, 'VIEWER_WRITE_DENIED']);
      const unauthorized = await http.post(staffId, real.path, real.body);
      expect(unauthorized.status).toBe(403);
      expect(unauthorized.body.code).not.toBe('CLIENT_FINANCE_SCOPE_DENIED'); // mali izni vardır; ret işlem yetkisinindir
      expect(await rows()).toEqual(before);

      const accepted = await http.post(approverId, real.path, real.body);
      expect([accepted.status, accepted.status === 201 ? undefined : accepted.body]).toEqual([201, undefined]);
      expect(await rows()).not.toEqual(before);
    });

    it('mahsup iki dosyaya bağlıdır: ödenecek ya da masraf dosyasından biri görünmüyorsa uygulama ve iptal 404 alır, satır yazılmaz', async () => {
      const mixed = await prepare(w.adminId, '/client-offsets', { ...offsetDto(w, 50, 'karma'), expenseCaseId: hidden.caseId, expenseRequestId: hidden.expenseRequestId });
      const before = await rows();
      flag.on();
      const legs = [
        { expenseCaseId: hidden.caseId, expenseRequestId: hidden.expenseRequestId },
        { payableCaseId: hidden.caseId, payableCaseClientId: hidden.caseClientId },
      ];
      for (const [i, leg] of legs.entries()) {
        const res = await http.post(w.adminId, '/client-offsets', { ...offsetDto(w, 50, `gizli-bacak-${i}`), ...leg });
        expectHiddenResponse(res, nf('Dosya bulunamadı'), [hidden.caseId, `GIZLI-${w.suffix}`]);
      }
      const undo = await http.post(w.adminId, `/client-offsets/${mixed.offsetId}/reverse`, { reason: 'Sentetik mahsup iptali', idempotencyKey: `karma-iptal-${w.suffix}` });
      expectHiddenResponse(undo, nf('Mahsup kaydı bulunamadı'), [hidden.caseId, `GIZLI-${w.suffix}`]);
      expect(await rows()).toEqual(before);
    });

    it.each(['PENDING_APPROVAL', 'APPROVED'] as const)('ödeme kesinleştirme: gövdede görünen dosya, yolda gizli dosyanın onay talebi (%s) → var olmayan talebin yanıtı; talebin durumu öğrenilemez', async (status) => {
      const intent = { caseId: hidden.caseId, caseClientId: hidden.caseClientId, idempotencyKey: `gizli-odeme-${w.suffix}` };
      const id = status === 'APPROVED' ? await approvedPayout(intent) : ((await prepare(w.adminId, '/client-payouts/request', payoutDto(intent))).data.approvalRequestId as string);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe(status);
      const before = await rows();
      flag.on();
      const body = payoutDto({ idempotencyKey: intent.idempotencyKey });
      const missing = await http.post(approverId, `/client-payouts/${MISSING}/finalize`, body);
      const other = await http.post(approverId, `/client-payouts/${id}/finalize`, body);
      expectHiddenResponse(missing, nf('Onay talebi bulunamadı.'), []);
      expectHiddenResponse(other, nf('Onay talebi bulunamadı.'), [hidden.caseId, 'PENDING_APPROVAL', 'APPROVED']);
      expect(await rows()).toEqual(before);
    });

    it.each([
      ['mali aktarım talebi', { actionCode: 'UNOWNED_EXPENSE_TRANSFER', targetType: 'UNOWNED_EXPENSE' }],
      ['ödemeyle aynı işlem, başka hedef', { actionCode: 'CLIENT_PAYOUT_POST', targetType: 'COLLECTION_DISPOSITION' }],
      ['ödeme hedefli, başka işlem', { actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'CLIENT_PAYOUT_REQUEST' }],
    ])('ödeme kesinleştirme: görünen dosyanın başka tür onay talebi (%s) var olmayan taleple aynı 404 yanıtını alır; talep değişmez', async (_label, kind) => {
      for (const status of ['PENDING_APPROVAL', 'APPROVED'] as const) {
        const { id } = await db.officeApprovalRequest.create({
          data: { tenantId: w.tenantId, ...kind, status, targetRef: randomUUID(), requesterUserId: w.adminId, savedIntent: { caseId: w.caseId, amount: '777.43' }, payloadHash: 'sentetik' } as never,
        });
        const before = [await rows(), await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })];
        for (const mode of ['off', 'on'] as const) {
          flag[mode]();
          const body = payoutDto({ idempotencyKey: `baska-tur-${w.suffix}` });
          const missing = await http.post(approverId, `/client-payouts/${MISSING}/finalize`, body);
          const other = await http.post(approverId, `/client-payouts/${id}/finalize`, body);
          expectHiddenResponse(missing, nf('Onay talebi bulunamadı.'), []);
          expectHiddenResponse(other, nf('Onay talebi bulunamadı.'), ['777', id, status]);
        }
        expect([await rows(), await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })]).toEqual(before);
      }
    });

    it('ödeme talebi: görünen dosya + gizli dosyanın alacaklısı, var olmayan alacaklıyla aynı yanıtı alır (bugünkü 400) ve talep oluşmaz', async () => {
      const before = await rows();
      flag.on();
      const missing = await http.post(w.adminId, '/client-payouts/request', payoutDto({ caseClientId: MISSING }));
      const other = await http.post(w.adminId, '/client-payouts/request', payoutDto({ caseClientId: hidden.caseClientId }));
      expect([other.status, other.body]).toEqual([missing.status, missing.body]);
      expect(missing.status).toBe(400);
      expect(await rows()).toEqual(before);
    });

    it('ödeme talebi: gizli dosyanın talebinin anahtarı görünen dosyayla kullanılırsa 409 döner; gizli talebin kimliği ve durumu (bekliyor / onaylı) öğrenilemez, satır değişmez', async () => {
      const intent = { caseId: hidden.caseId, caseClientId: hidden.caseClientId, idempotencyKey: `gizli-talep-${w.suffix}` };
      const id = (await prepare(w.adminId, '/client-payouts/request', payoutDto(intent))).data.approvalRequestId as string;
      const reuse = async () => {
        const before = await rows();
        flag.on();
        const res = await http.post(w.adminId, '/client-payouts/request', payoutDto({ idempotencyKey: intent.idempotencyKey }));
        flag.off();
        expect([res.status, res.body.code]).toEqual([409, 'PAYOUT_APPROVAL_RENEWAL_CONFLICT']);
        for (const secret of [id, hidden.caseId, hidden.caseClientId]) expect(JSON.stringify(res.body)).not.toContain(secret);
        expect(await rows()).toEqual(before);
        return res.body;
      };
      const pending = await reuse();
      await prepare(approverId, `/office-approvals/${id}/approve`);
      expect(await reuse()).toEqual(pending);
    });
  });

  it('ödeme talebi: bekleyen talep aynı anahtar ve aynı içerikle yeniden gönderilince aynı talep döner; içerik değişmişse 409 alır, eski talep yeni istekmiş gibi dönmez', async () => {
    const first = (await prepare(w.adminId, '/client-payouts/request', payoutDto())).data;
    const before = await rows();
    const retry = await http.post(w.adminId, '/client-payouts/request', payoutDto());
    expect([retry.status, retry.body.data]).toEqual([201, first]);
    for (const changed of [{ amount: '300' }, { note: 'Değişen not' }]) {
      const res = await http.post(w.adminId, '/client-payouts/request', payoutDto(changed));
      expect([res.status, res.body.code]).toEqual([409, 'PAYOUT_APPROVAL_RENEWAL_CONFLICT']);
      expect(res.body.message).toMatch(/kontrol edin/);
    }
    expect(await rows()).toEqual(before);
  });

  it.each(WRITES)('bayrak kapalı — %s: kapsam aranmaz; dosyayla ilişkisi olmayan yetkili kullanıcının işlemi bugünkü gibi tamamlanır', async (_route, write) => {
    const { real } = await write.arrange();
    const before = await rows();
    if (_route.endsWith('/approve')) {
      // Owner kararı 27.12.2026, soru 51-B: mali onayı yalnız mali yetki sahibi ya da ikinci mali yetkili verir; yönetici ortak olmak yetmez.
      const refused = await http.post(outsiderId, real.path, real.body);
      expect([refused.status, refused.body.code]).toEqual([403, 'FINANCE_APPROVER_NOT_AUTHORIZED']);
      expect(await rows()).toEqual(before);
      await appointWorldFinanceAuthority(db, w, outsiderId);
    }
    const res = await http.post(outsiderId, real.path, real.body);
    expect([res.status, res.status === 201 ? undefined : res.body]).toEqual([201, undefined]);
    expect(await rows()).not.toEqual(before);
  });
});
