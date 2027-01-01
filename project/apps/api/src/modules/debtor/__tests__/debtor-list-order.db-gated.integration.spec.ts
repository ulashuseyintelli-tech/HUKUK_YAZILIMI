/**
 * Borçlu listelerinin sırası kaydın eklenme sırasıdır: bir satır güncellenince (pasife alınıp geri açılınca) PostgreSQL onu dosyanın
 * sonuna yazar; sıralaması olmayan okuma listeyi değişmiş gösterir. Kayıtların hepsi sentetiktir.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseService } from '../../case/case.service';
import { loadCaseLiabilityContext } from '../../claim-liability/claim-liability.reader';
import { PortalService } from '../../portal/portal.service';
import { ReportService } from '../../report/report.service';
import { RiskService } from '../../risk/risk.service';
import { DebtorService } from '../debtor.service';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Borçlu sırası testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('borçlu listelerinin sırası güncellemeyle değişmez', () => {
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const tenantId = `borclu-sira-${randomUUID().slice(0, 8)}`;
  const names = ['Sentetik Bir', 'Sentetik İki', 'Sentetik Üç'];
  const make = <T>(Service: unknown, ...rest: unknown[]) => new (Service as new (...args: unknown[]) => T)(db, ...rest);
  let clientId: string;
  let caseId: string;
  let firstDebtorId: string;
  let links: string[];
  let fileNumbers: string[];

  beforeAll(async () => {
    await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik büro' } });
    clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik Müvekkil' } as never })).id;
    const file = async (no: string) => (await db.case.create({ data: { tenantId, fileNumber: `${no}-${tenantId}`, type: 'GENERAL_EXECUTION', clientId, showToClient: true, principalAmount: 1000 } as never })).id;
    caseId = await file('A');
    links = [];
    for (const name of names) {
      const debtor = await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name } as never });
      firstDebtorId ??= debtor.id;
      links.push((await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id } })).id);
    }
    for (const no of ['B', 'C']) await db.caseDebtor.create({ data: { caseId: await file(no), debtorId: firstDebtorId } });
    fileNumbers = ['A', 'B', 'C'].map((no) => `${no}-${tenantId}`);
    // İlk borçlunun ilk bağı yeniden yazılır
    for (const lifecycleStatus of ['PASSIVE', 'ACTIVE'] as const) await db.caseDebtor.update({ where: { id: links[0] }, data: { lifecycleStatus } });
  });
  afterAll(async () => { await db.tenant.delete({ where: { id: tenantId } }); await db.$disconnect(); });

  it('sıralaması olmayan okuma gerçekten kayar (ölçümün dayanağı)', async () => {
    const rows = await db.$queryRaw<{ id: string }[]>`SELECT id FROM "CaseDebtor" WHERE "caseId" = ${caseId} ORDER BY ctid`;
    expect(rows.map((row) => row.id)).toEqual([links[1], links[2], links[0]]);
  });

  it('dosya borç raporu', async () => {
    const collections = { allocationVerified: async () => true, getCollectedBreakdown: async () => ({}) };
    const report = await make<ReportService>(ReportService, collections, { checkPreHacizIntelligence: async () => ({ overallLevel: 'YOK', debtors: [] }) }).getCaseDebtReport(tenantId, caseId);
    expect(report.debtors.map((row) => row.name)).toEqual(names);
  });

  it('portal dosya listesi ve dosya ayrıntısı', async () => {
    const portal = make<PortalService>(PortalService);
    const row = (await portal.getClientCases(clientId, tenantId)).find(({ id }) => id === caseId)!;
    expect(row.debtors.map(({ debtor }) => debtor.name)).toEqual(names);
    expect((await portal.getCaseDetail(caseId, clientId, tenantId)).debtors.map(({ debtor }) => debtor.name)).toEqual(names);
  });

  it('borçlu kartının dosyaları (kapsam süzgeciyle ve süzgeçsiz)', async () => {
    const audit = {};
    const plain = await make<DebtorService>(DebtorService, audit, {}).findOne(tenantId, firstDebtorId);
    expect(plain.caseDebtors.map((row) => row.case.fileNumber)).toEqual(fileNumbers);
    const scoped: DebtorService = Object.assign(make<object>(DebtorService, audit, {}), { caseViewScope: { caseRowFilter: async () => ({ tenantId }) } }) as never;
    const card = await scoped.findOneForActor(tenantId, firstDebtorId, 'aktor') as unknown as typeof plain;
    expect(card.caseDebtors.map((row) => row.case.fileNumber)).toEqual(fileNumbers);
  });

  it('dosya listesi, sorumluluk bağlamı ve riskli dosyalar', async () => {
    const context = await loadCaseLiabilityContext(db as never, { tenantId, caseId, items: [], always: true });
    expect(context.caseDebtors.map((row) => row.caseDebtorId)).toEqual(links);
    const cases: CaseService = Object.assign(make<object>(CaseService), { caseViewScopeService: { scopeWhere: async () => null, expenseScopeWhere: async () => null } }) as never;
    const list = await cases.findAll(tenantId, {} as never);
    const listed = (list as unknown as { data: { id: string; debtors: { debtor: { name: string } }[] }[] }).data.find(({ id }) => id === caseId)!;
    expect(listed.debtors.map(({ debtor }) => debtor.name)).toEqual(names);
    await db.case.update({ where: { id: caseId }, data: { riskScore: 90 } });
    const risky = (await make<RiskService>(RiskService).getHighRiskCases(tenantId)).find(({ id }) => id === caseId)!;
    expect(risky.debtors.map(({ debtor }) => debtor.name)).toEqual(names);
  });
});
