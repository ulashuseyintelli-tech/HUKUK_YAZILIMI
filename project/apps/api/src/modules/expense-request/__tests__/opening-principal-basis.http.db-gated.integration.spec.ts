/**
 * Peşin harcın matrahı hangi kayıttan okunur ve okunamayınca ne söylenir: gerçek HTTP, gerçek PostgreSQL, geçici tarife dizini.
 * 2027 tutarları sentetiktir; depodaki tarife dosyalarına dokunulmaz.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as yaml from 'js-yaml';
import * as request from 'supertest';
import { buildScopeApp, scopeFlag } from '../../../../test/p3-scope-world';
import { accruing, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditModule } from '../../audit/audit.module';
import { CaseBalanceModule } from '../../case-balance/case-balance.module';
import { CaseModule } from '../../case/case.module';
import { CLAIM_ITEM_CASE_TARGET_TYPE, CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE } from '../../claim-item/claim-item-approval.constants';
import { CostPackageModule } from '../../cost-package/cost-package.module';
import { PolicyEngineModule } from '../../policy-engine/policy-engine.module';
import { StageTriggerModule } from '../../stage-trigger/stage-trigger.module';
import { TariffModule } from '../../tariff/tariff.module';
import { UyapModule } from '../../uyap/uyap.module';
import { automationExpenseSetMetadata } from '../automatic-stage-expense-set';
import { ExpenseRequestModule } from '../expense-request.module';
import { appointWorldFinanceAuthority, createRemainingWorld, grantWorldFinance, RemainingWorld } from './expense-remaining-world.fixture';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Peşin harç matrahı testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const NOW = '2027-01-04T07:00:00Z';
const PRINCIPAL = 77743; // binde 5 = 388,72
const BASVURMA_2027 = 935.7;
const UNDECIDED = 'matrahı belirlenmedi';

describeDb('Peşin harcın matrahı (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const env = { data: process.env.HUKUK_DATA_ROOT, ocr: process.env.HUKUK_OCR_MODELS_ROOT };
  const roots = ['data', 'ocr'].map((name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `matrah-${name}-`))));
  const dir = path.join(roots[0], 'tariffs');
  const flag = scopeFlag('UYAP_AVAILABLE');
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  let packageCode: string;
  let sequence = 0;

  const call = (verb: 'get' | 'post' | 'put', url: string, body: object = {}) =>
    request(app.getHttpServer())[verb](url).set('x-test-user-id', w.adminId).set('Idempotency-Key', randomUUID()).send(body);
  const sheet2027 = (over: (tariff: any) => void = () => undefined) => {
    const tariff = yaml.load(fs.readFileSync(path.join(dir, '2026.yaml'), 'utf8')) as any;
    Object.assign(tariff, { year: 2027, effective_date: '2027-01-01' });
    tariff.fixed_fees.application_fee.amount = BASVURMA_2027;
    for (const type of ['UETS', 'NORMAL', 'FAST']) { delete tariff.postage[type].earlier; tariff.postage[type].effective_from = '2027-01-01'; }
    over(tariff);
    return tariff;
  };
  const approve = (over?: (tariff: any) => void) => call('put', '/tariffs/2027', { ...sheet2027(over), basis: 'Sentetik dayanak' });
  const newCase = async (principalAmount?: number) => {
    const row = await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `MATRAH-${++sequence}-${w.suffix}`, clientId: w.clientId, currency: 'TRY', caseDate: new Date('2027-01-04T00:00:00Z'), principalAmount } });
    await db.caseClient.create({ data: { caseId: row.id, clientId: w.clientId, role: 'ALACAKLI' } });
    return row.id;
  };
  const debt = (caseId: string, itemType: string, amount: number, extra: Record<string, unknown> = {}) =>
    seedClaimItem(db, { tenantId: w.tenantId, caseId }, itemType, amount, { ...accruing('2027-01-04'), ...extra });
  const due = async (caseId: string, type: string, amount: number) =>
    (await db.due.create({ data: { caseId, type: type as never, amount, currency: 'TRY', dueDate: new Date('2027-01-04T00:00:00Z'), description: 'Sentetik borç' } as never })).id;
  const compute = (caseId: string, extra: object = {}) => call('post', '/cost-packages/compute', { caseId, packageCode, ...extra });
  const packageRate = async (caseId: string) => (await compute(caseId, { acceptIncomplete: true })).body.items?.find((row: { itemCode: string }) => row.itemCode === 'PESIN_HARC')?.suggestedAmount;
  const openSet = (caseId: string) => call('post', `/expense-requests/case/${caseId}/opening`);
  const setRate = async (requestId: string) => Number((await db.expenseRequestItem.findFirst({ where: { expenseRequestId: requestId, itemCode: 'PESIN_HARC' } }))?.finalAmount);
  const prepare = async (caseId: string) => (await call('post', `/cases/${caseId}/uyap/prepare`)).body as { action: string; blockReason?: string };
  const credit = (caseId: string, amount: number) => call('post', `/cases/${caseId}/balance/credit`, { amount, currency: 'TRY', source: 'manual', clientId: w.clientId });
  const fromPackage = (caseId: string, items: object[], code = packageCode) => call('post', '/expense-requests/from-package', { caseId, packageCode: code, items, idempotencyKey: randomUUID() });
  const item = (itemCode: string, suggestedAmount: number) => ({ itemCode, label: 'Sentetik kalem', suggestedAmount, finalAmount: suggestedAmount });

  beforeAll(async () => {
    Object.assign(process.env, { HUKUK_DATA_ROOT: roots[0], HUKUK_OCR_MODELS_ROOT: roots[1] });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../../../config/tariffs/2026.yaml'), path.join(dir, '2026.yaml'));
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    flag.on();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    app = await buildScopeApp(() => db, [AuditModule, TariffModule, CaseModule, CostPackageModule, ExpenseRequestModule, CaseBalanceModule, StageTriggerModule, UyapModule, PolicyEngineModule]);
    app.useLogger(false);
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    await appointWorldFinanceAuthority(db, w);
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    const poa = await db.clientPowerOfAttorney.create({ data: { tenantId: w.tenantId, clientId: w.clientId, dateIssued: new Date('2026-01-10'), status: 'ACTIVE', isActive: true, isLimited: false, scopeType: 'GENEL' } });
    await db.poaLawyer.create({ data: { tenantId: w.tenantId, poaId: poa.id, lawyerId: lawyer.id } });
    packageCode = `MATRAH_${w.suffix}`;
    const items = [{ itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', defaultAmount: 615.4, sortOrder: 0 }, { itemCode: 'PESIN_HARC', label: 'Peşin Harç', defaultAmount: 0, sortOrder: 1 }];
    await db.costPackage.create({ data: { tenantId: w.tenantId, code: packageCode, name: 'Sentetik açılış', isSystem: false, items: { create: items } } });
    if (!(await db.costPackage.findFirst({ where: { code: 'UYAP_PRE', tenantId: null } }))) {
      await db.costPackage.create({ data: { tenantId: w.tenantId, code: 'UYAP_PRE', name: 'UYAP öncesi', isSystem: false, items: { create: items } } });
    }
    expect((await approve()).status).toBe(200);
  });
  afterAll(async () => {
    try {
      flag.restore();
      await app?.close();
      await db?.$disconnect();
    } finally {
      jest.useRealTimers();
      for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
      for (const [key, value] of [['HUKUK_DATA_ROOT', env.data], ['HUKUK_OCR_MODELS_ROOT', env.ocr]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  describe('Y1 — asıl alacak kalemi olmayan borç', () => {
    const debts: Array<[string, (caseId: string) => Promise<unknown>]> = [
      ['nafaka', (id) => due(id, 'NAFAKA', PRINCIPAL)],
      ['cezai şart', (id) => debt(id, 'CONTRACTUAL_PENALTY', PRINCIPAL)],
      ['tazminat', (id) => debt(id, 'PENALTY', PRINCIPAL)],
      ['vekâlet ücreti', (id) => debt(id, 'ATTORNEY_FEE', PRINCIPAL, { attorneyFeeBasis: 'JUDGMENT_AWARDED' })],
    ];

    it.each(debts)('%s: ileti "kayıtlı değil" demez, matrahın belirlenmediğini söyler; hiçbir yere 0 yazılmaz', async (label, seed) => {
      const id = await newCase();
      await seed(id);
      const opening = await openSet(id);
      expect([opening.status, opening.body.code]).toEqual([409, 'OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED']);
      const suggestion = await compute(id);
      expect([suggestion.status, suggestion.body.code]).toEqual([409, 'COST_PACKAGE_PRINCIPAL_BASIS_UNDECIDED']);
      const status = (await call('get', `/expense-requests/case/${id}/opening-status`)).body.automaticCalculation;
      expect(status).toMatchObject({ calculable: false, reasonCode: 'OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED' });
      for (const message of [opening.body.message, suggestion.body.message, status.message]) {
        expect(message).toContain(UNDECIDED);
        expect(message).toContain(label);
        expect(message).not.toContain('kayıtlı değil');
      }
      expect(await db.expenseRequest.count({ where: { caseId: id } })).toBe(0);
    });

    it.each(debts)('%s: avukat masrafı elle girip karşılayınca UYAP hazırlığı açılır; karşılanmadan açılmaz', async (_label, seed) => {
      const id = await newCase();
      await seed(id);
      await credit(id, 5000);
      const before = await prepare(id);
      expect(before.action).toBe('BLOCKED');
      expect(before.blockReason).toContain(UNDECIDED);
      expect(before.blockReason).toContain('elle girilerek');
      const manual = (amount: number, paidByLawyer: boolean) => call('post', '/expense-requests', {
        caseId: id, clientId: w.clientId, paidByLawyer, idempotencyKey: randomUUID(),
        items: [{ type: 'BASVURMA_HARCI', description: 'Başvurma harcı', amount: BASVURMA_2027 }, { type: 'PESIN_HARC', description: 'Peşin harç', amount }],
      });
      expect((await manual(0, true)).status).toBe(400);
      const pending = await manual(777.43, false);
      expect(pending.status).toBe(201);
      await db.expenseRequest.update({ where: { id: pending.body.id }, data: { gateType: 'BLOCKING' } });
      expect((await prepare(id)).action).toBe('BLOCKED');
      await db.expenseRequest.update({ where: { id: pending.body.id }, data: { status: 'CANCELLED' } });
      expect((await prepare(id)).action).toBe('BLOCKED');
      expect((await manual(777.43, true)).status).toBe(201);
      expect((await prepare(id)).action).toBe('READY');
    });

    it('hiç borcu olmayan dosyada ileti değişmez: asıl alacak kayıtlı değil', async () => {
      const id = await newCase();
      const opening = await openSet(id);
      expect([opening.status, opening.body.code]).toEqual([409, 'OPENING_EXPENSE_PRINCIPAL_MISSING']);
      expect(opening.body.message).toContain('kayıtlı değil');
      expect((await prepare(id)).action).toBe('BLOCKED');
    });
  });

  describe('Y2 — iptal, feragat ya da onay bekleyen kalem matraha girmez', () => {
    it.each(['CANCELLED', 'WAIVED'])('etkin 10.000 + %s 77.743: paket ve açılış seti yalnız etkin kalemi okur', async (status) => {
      const id = await newCase();
      await debt(id, 'PRINCIPAL', 10000);
      await debt(id, 'PRINCIPAL', PRINCIPAL, { status });
      expect(await packageRate(id)).toBe(50);
      const opening = await openSet(id);
      expect(opening.status).toBe(201);
      expect(await setRate(opening.body.id)).toBe(50);
    });

    it.each(['CANCELLED', 'WAIVED'])('yalnız %s kalem varsa dosya kartındaki eski tutara dönülmez', async (status) => {
      const id = await newCase(PRINCIPAL);
      await debt(id, 'PRINCIPAL', PRINCIPAL, { status });
      expect((await compute(id)).body.code).toBe('COST_PACKAGE_PRINCIPAL_MISSING');
      expect((await openSet(id)).body.code).toBe('OPENING_EXPENSE_PRINCIPAL_MISSING');
      await credit(id, 5000);
      expect((await prepare(id)).action).toBe('BLOCKED');
    });

    it('onayı bekleyen ekleme talebi kalem değildir: matrah onaylı kalemdir', async () => {
      const id = await newCase();
      await debt(id, 'PRINCIPAL', 10000);
      await db.officeApprovalRequest.create({ data: {
        tenantId: w.tenantId, actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE, targetType: CLAIM_ITEM_CASE_TARGET_TYPE, targetRef: id, requesterUserId: w.adminId, payloadHash: randomUUID(),
        savedIntent: { operation: 'CREATE', caseId: id, proposedPatch: { itemType: 'PRINCIPAL', amount: PRINCIPAL, currency: 'TRY' } },
      } });
      expect(await packageRate(id)).toBe(50);
      expect(await setRate((await openSet(id)).body.id)).toBe(50);
    });

    it('iptal edilmiş dövizli kalem TL dosyayı dövizli saydırmaz', async () => {
      const id = await newCase();
      await debt(id, 'PRINCIPAL', 10000);
      await debt(id, 'PRINCIPAL', 777, { currency: 'USD', status: 'CANCELLED' });
      expect(await packageRate(id)).toBe(50);
      expect((await openSet(id)).status).toBe(201);
    });
  });

  it('Y3 — faiz oranı okunamadığı için oluşmayan setin nedeni e-posta istenmeden üç uçta da söylenir', async () => {
    const created = await call('post', '/cases', {
      fileNumber: `FAIZ-${w.suffix}`, type: 'GENERAL_EXECUTION', interestType: 'YASAL', currency: 'TRY', startDate: '2027-01-01',
      creditors: [{ id: w.clientId, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil' }], dues: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: PRINCIPAL, dueDate: '2026-12-01' }],
    });
    expect(created.status).toBe(201);
    expect(created.body.openingExpenseRequest).toMatchObject({ status: 'NOT_CREATED', reasonCode: 'INTEREST_RATE_UNAVAILABLE', expenseEmailRequested: false, requiredInfo: ['Takip öncesi dönemin faiz oranı'] });
    const status = (await call('get', `/expense-requests/case/${created.body.id}/opening-status`)).body;
    expect(status.automaticCalculation).toMatchObject({ calculable: false, reasonCode: 'INTEREST_RATE_UNAVAILABLE' });
    const sets = (await call('get', `/expense-requests/case/${created.body.id}/automatic-sets`)).body;
    expect(sets.gaps).toEqual([expect.objectContaining({ kind: 'OPENING', reasonCode: 'INTEREST_RATE_UNAVAILABLE', creatable: false })]);
    const manual = await openSet(created.body.id);
    expect([manual.status, manual.body.message]).toEqual([409, status.automaticCalculation.message]);
    expect(await db.expenseRequest.count({ where: { caseId: created.body.id } })).toBe(0);
  });

  describe('Y4 — kart özeti kalemlerle çelişiyorsa kalemler okunur', () => {
    it('kart 1.000, kalem 77.743: kalemlere göre yetmeyen avansla hazır denmez', async () => {
      const id = await newCase(1000);
      await debt(id, 'PRINCIPAL', PRINCIPAL);
      expect(await packageRate(id)).toBe(388.72);
      await credit(id, 1100);
      expect((await prepare(id)).action).toBe('OPEN_EXPENSE_MODAL');
    });

    it('açılışta borç satırıyla, sonra onayla eklenen asıl alacağın toplamı okunur', async () => {
      const id = await newCase(10000);
      const dueId = await due(id, 'PRINCIPAL', 10000);
      await debt(id, 'PRINCIPAL', 10000, { metadata: { dueSync: { sourceDueId: dueId } } });
      await debt(id, 'PRINCIPAL', PRINCIPAL);
      expect(await packageRate(id)).toBe(438.72);
      expect(await setRate((await openSet(id)).body.id)).toBe(438.72);
    });

    it('birbirine bağlı olmayan borç satırı ile kalem farklı tutardaysa çelişki söylenir, hazır denmez', async () => {
      const id = await newCase(10000);
      await due(id, 'PRINCIPAL', 10000);
      await debt(id, 'PRINCIPAL', PRINCIPAL);
      const refused = await compute(id);
      expect([refused.status, refused.body.code]).toEqual([409, 'COST_PACKAGE_PRINCIPAL_CONFLICT']);
      expect(refused.body.message).toContain('uyuşmuyor');
      expect((await openSet(id)).body.code).toBe('OPENING_EXPENSE_PRINCIPAL_CONFLICT');
      await credit(id, 5000);
      expect((await prepare(id)).action).toBe('BLOCKED');
    });
  });

  describe('borç satırı ile kalemin bağı okunamayan dosya (B-3)', () => {
    const bound = async (caseId: string, amount: number, dueId: string, extra: object = {}) => debt(caseId, 'PRINCIPAL', amount, { metadata: { dueSync: { sourceDueId: dueId } }, ...extra });
    const transition = (caseId: string, stageCode: string) =>
      db.caseLifecycle.create({ data: { caseId, stage: 'SEIZURE', action: 'test', description: 'sentetik geçiş', triggeredBy: 'AUTO', metadata: automationExpenseSetMetadata(stageCode) as never } });
    const broken: Array<[string, string, (id: string) => Promise<unknown>]> = [
      ['aynı borca iki kalem bağlı', 'DUE_CANONICAL_BINDING_AMBIGUOUS', async (id) => { const source = await due(id, 'PRINCIPAL', 10000); await bound(id, 10000, source); await bound(id, 500, source); }],
      ['para birimi uyuşmuyor', 'DUE_CANONICAL_CURRENCY_MISMATCH', async (id) => bound(id, 10000, await due(id, 'PRINCIPAL', 10000), { currency: 'USD' })],
    ];

    it.each(broken)('%s: durum uçları 200 döner ve nedeni söyler; öteki aşama setleri görünür, açılış seti yazılmaz', async (_name, code, seed) => {
      const id = await newCase(10000);
      await seed(id);
      await transition(id, 'RE_NOTIFICATION');
      await transition(id, 'SEIZURE');
      const status = await call('get', `/expense-requests/case/${id}/opening-status`);
      expect([status.status, status.body.automaticCalculation?.calculable, status.body.automaticCalculation?.reasonCode]).toEqual([200, false, code]);
      expect(status.body.automaticCalculation.message).toMatch(/^Açılış masraf talebi oluşturulmadı\. .*bağlı/);
      const sets = await call('get', `/expense-requests/case/${id}/automatic-sets`);
      expect(sets.status).toBe(200);
      const gaps = Object.fromEntries(sets.body.gaps.map((gap: any) => [gap.stageCode, gap]));
      expect(Object.keys(gaps).sort()).toEqual(['OPENING', 'RE_NOTIFICATION', 'SEIZURE']);
      expect([gaps.OPENING.reasonCode, gaps.OPENING.creatable, gaps.RE_NOTIFICATION.creatable, gaps.SEIZURE.creatable]).toEqual([code, false, true, false]);
      // Nedeni söyleyen yanıt tutar taşımaz
      expect(JSON.stringify([status.body, sets.body])).not.toMatch(/amount|10000|10500|"total/i);

      const opening = await openSet(id);
      expect([opening.status, opening.body.code]).toEqual([409, code]);
      // Haciz harcı aynı okunamayan asıl alacağın oranıdır: iki kez sayılmış matrahla talep yazılmaz. Yeniden tebligat matraha bağlı değildir
      const seizure = await call('post', `/expense-requests/case/${id}/stage/SEIZURE`, { automationTransitionId: gaps.SEIZURE.transitionId });
      expect([seizure.status, seizure.body.code, seizure.body.message]).toEqual([409, gaps.SEIZURE.reasonCode, gaps.SEIZURE.message]);
      expect(await db.expenseRequest.count({ where: { caseId: id } })).toBe(0);
      expect((await call('post', `/expense-requests/case/${id}/stage/RE_NOTIFICATION`, { automationTransitionId: gaps.RE_NOTIFICATION.transitionId })).status).toBe(201);
    });

    it('açılış seti varken bağ sonradan bozulursa durum yine okunur, ikinci set yazılmaz', async () => {
      const id = await newCase(10000);
      const source = await due(id, 'PRINCIPAL', 10000);
      await bound(id, 10000, source);
      expect((await openSet(id)).status).toBe(201);
      await bound(id, 500, source);
      const status = await call('get', `/expense-requests/case/${id}/opening-status`);
      expect([status.status, status.body.openingRequestExists]).toEqual([200, true]);
      const sets = await call('get', `/expense-requests/case/${id}/automatic-sets`);
      expect([sets.status, sets.body.gaps]).toEqual([200, []]);
      expect((await openSet(id)).status).toBe(400); // zaten oluşturulmuş
      expect(await db.expenseRequest.count({ where: { caseId: id } })).toBe(1);
    });
  });

  describe('Y5 — kod ve tarife kaçakları', () => {
    it.each(['basvurma_harci', 'BASVURMA_HARCI ', ' Başvurma Harcı', 'başvurma-harcı'])('"%s" yazımı resmî kalemi denetimden kaçırmaz', async (code) => {
      const id = await newCase(PRINCIPAL);
      const stale = await fromPackage(id, [item(code, 732)]);
      expect([stale.status, stale.body.code]).toEqual([409, 'COST_PACKAGE_SUGGESTION_STALE']);
      const current = await fromPackage(id, [item(code, BASVURMA_2027)]);
      expect(current.status).toBe(201);
      expect((await db.expenseRequestItem.findFirstOrThrow({ where: { expenseRequestId: current.body.id } })).itemCode).toBe('BASVURMA_HARCI');
    });

    it.each([['tanınmayan kod', 'OLMAYAN_KALEM', undefined], ['genel harç kodu', 'HARC', undefined], ['genel "diğer" kodu', 'DIGER', undefined], ['tanınmayan paket', 'OLMAYAN_KALEM', 'YOK_PAKET']])(
      'pakette olmayan ve tarifeden denetlenemeyen kalem öneri diye kaydedilmez (%s)', async (_name, code, pack) => {
        const id = await newCase(PRINCIPAL);
        const response = await fromPackage(id, [item(code, 732)], pack);
        expect([response.status, response.body.code]).toEqual([409, 'COST_PACKAGE_ITEM_NOT_IN_PACKAGE']);
        expect(response.body.message).toContain('elle');
        expect(await db.expenseRequest.count({ where: { caseId: id } })).toBe(0);
      });

    it('tarifede resmî harç kuruşun altında ya da büro gideri türüyle 0 girilemez', async () => {
      const tricks: Array<(tariff: any) => void> = [
        (t) => { t.fixed_fees.application_fee.amount = 0.001; },
        (t) => { Object.assign(t.fixed_fees.application_fee, { amount: 0, item_type: 'EXPENSE' }); },
        (t) => { Object.assign(t.fixed_fees.bar_stamp_fee, { amount: 0.004, item_type: 'EXPENSE' }); },
        (t) => { Object.assign(t.seizure_fees.haciz_harci, { amount: 0, item_type: 'EXPENSE' }); },
        (t) => { t.sale_fees.satis_harci.amount = 0.001; },
        (t) => { t.postage.NORMAL.amount = 0.001; },
      ];
      const results = [];
      for (const trick of tricks) results.push((await approve(trick)).body.code);
      expect(results).toEqual(tricks.map(() => 'TARIFF_DATA_INVALID'));
      expect((await approve((t) => { t.fixed_fees.file_expense.amount = 0; })).status).toBe(200);
      expect((await approve()).status).toBe(200);
    });
  });
});
