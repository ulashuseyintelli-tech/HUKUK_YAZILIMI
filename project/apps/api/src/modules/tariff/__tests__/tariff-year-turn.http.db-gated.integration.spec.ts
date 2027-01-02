/**
 * Yıl dönümünde (31.12 → 01.01, Türkiye saati) resmî harç tutarı: gerçek HTTP, gerçek PostgreSQL ve geçici tarife dizini.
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
import { CostPackageModule } from '../../cost-package/cost-package.module';
import { appointWorldFinanceAuthority, createRemainingWorld, grantWorldFinance, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { FeeEngineModule } from '../../fee-engine/fee-engine.module';
import { PolicyEngineModule } from '../../policy-engine/policy-engine.module';
import { StageTriggerModule } from '../../stage-trigger/stage-trigger.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TariffModule } from '../tariff.module';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Yıl dönümü testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const LAST = '2026-12-31T20:30:00Z'; // 31.12.2026 23:30 TSİ
const EDGE = '2026-12-31T21:05:00Z'; // 01.01.2027 00:05 TSİ, UTC hâlâ 2026
const BASIS = 'Sentetik dayanak';
const BASVURMA_2027 = 935.7;
const PRINCIPAL = 77743;

describeDb('Yıl dönümü — resmî harç kayıtları (gerçek HTTP + PostgreSQL + geçici tarife dizini)', () => {
  jest.setTimeout(300_000);
  const env = { data: process.env.HUKUK_DATA_ROOT, ocr: process.env.HUKUK_OCR_MODELS_ROOT };
  const roots = ['data', 'ocr'].map((name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `yil-${name}-`))));
  const dir = path.join(roots[0], 'tariffs');
  const flag = scopeFlag('UYAP_AVAILABLE');
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  let saleCode: string;
  let openingCode: string;

  const at = (iso: string) => jest.setSystemTime(new Date(iso));
  const call = (verb: 'get' | 'post' | 'put' | 'delete', url: string, body: object = {}) =>
    request(app.getHttpServer())[verb](url).set('x-test-user-id', w.adminId).set('Idempotency-Key', randomUUID()).send(body);
  const sheet2027 = (over: (tariff: any) => void = () => undefined) => {
    const tariff = yaml.load(fs.readFileSync(path.join(dir, '2026.yaml'), 'utf8')) as any;
    Object.assign(tariff, { year: 2027, effective_date: '2027-01-01' });
    tariff.fixed_fees.application_fee.amount = BASVURMA_2027;
    for (const type of ['UETS', 'NORMAL', 'FAST']) { delete tariff.postage[type].earlier; tariff.postage[type].effective_from = '2027-01-01'; }
    over(tariff);
    return tariff;
  };
  const approve = (over?: (tariff: any) => void) => call('put', '/tariffs/2027', { ...sheet2027(over), basis: BASIS });
  const item = (itemCode: string, suggestedAmount: number, finalAmount = suggestedAmount) => ({ itemCode, label: 'Sentetik kalem', suggestedAmount, finalAmount });
  const fromPackage = (packageCode: string, items: object[], idempotencyKey: string = randomUUID()) => call('post', '/expense-requests/from-package', { caseId: w.caseId, packageCode, items, idempotencyKey });
  const compute = (packageCode: string, caseId = w.caseId, extra: object = {}) => call('post', '/cost-packages/compute', { caseId, packageCode, ...extra });
  const requestCount = (caseId = w.caseId) => db.expenseRequest.count({ where: { caseId } });
  const newCase = async (name: string, principalAmount?: number) => {
    const row = await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `${name}-${w.suffix}`, clientId: w.clientId, currency: 'TRY', caseDate: new Date('2026-12-30T00:00:00Z'), principalAmount } });
    await db.caseClient.create({ data: { caseId: row.id, clientId: w.clientId, role: 'ALACAKLI' } });
    return row.id;
  };

  beforeAll(async () => {
    Object.assign(process.env, { HUKUK_DATA_ROOT: roots[0], HUKUK_OCR_MODELS_ROOT: roots[1] });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../../../config/tariffs/2026.yaml'), path.join(dir, '2026.yaml'));
    jest.useFakeTimers({ now: new Date(LAST), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    flag.on();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    app = await buildScopeApp(() => db, [AuditModule, TariffModule, FeeEngineModule, CaseModule, CostPackageModule, ExpenseRequestModule, CaseBalanceModule, StageTriggerModule, UyapModule, PolicyEngineModule]);
    app.useLogger(false);
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    await appointWorldFinanceAuthority(db, w);
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    const poa = await db.clientPowerOfAttorney.create({ data: { tenantId: w.tenantId, clientId: w.clientId, dateIssued: new Date('2026-01-10'), status: 'ACTIVE', isActive: true, isLimited: false, scopeType: 'GENEL' } });
    await db.poaLawyer.create({ data: { tenantId: w.tenantId, poaId: poa.id, lawyerId: lawyer.id } });
    await db.case.update({ where: { id: w.caseId }, data: { principalAmount: PRINCIPAL, caseDate: new Date('2026-12-30T00:00:00Z') } });
    openingCode = `ACILIS_${w.suffix}`;
    saleCode = 'SATIS';
    await db.costPackage.create({ data: { tenantId: w.tenantId, code: openingCode, name: 'Sentetik açılış', isSystem: false, items: { create: [
      { itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', defaultAmount: 615.4, sortOrder: 0 },
      { itemCode: 'PESIN_HARC', label: 'Peşin Harç', defaultAmount: 0, sortOrder: 1 },
      { itemCode: 'HARC', label: 'Büronun harç kalemi', defaultAmount: 777.43, sortOrder: 2 },
    ] } } });
    if (!(await db.costPackage.findFirst({ where: { code: 'UYAP_PRE', tenantId: null } }))) {
      await db.costPackage.create({ data: { tenantId: w.tenantId, code: 'UYAP_PRE', name: 'UYAP öncesi', isSystem: false, items: { create: [
        { itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', defaultAmount: 615.4, sortOrder: 0 }, { itemCode: 'PESIN_HARC', label: 'Peşin Harç', defaultAmount: 0, sortOrder: 1 },
      ] } } });
    }
    if (!(await db.costPackage.findFirst({ where: { code: 'SATIS', tenantId: null } }))) {
      await db.costPackage.create({ data: { tenantId: w.tenantId, code: 'SATIS', name: 'Satış', isSystem: false, items: { create: [{ itemCode: 'SATIS_AVANSI', label: 'Satış Avansı', defaultAmount: 2000 }] } } });
    }
  });
  beforeEach(() => at(EDGE));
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

  it('B6 — 31.12 gecesi kaydedilen talebin aynı anahtarlı yinelemesi, tarife yokken de var olan talebi döner', async () => {
    at(LAST);
    const key = randomUUID();
    const items = [item('BASVURMA_HARCI', 732)];
    const first = await fromPackage(openingCode, items, key);
    expect(first.status).toBe(201);
    const count = await requestCount();
    at(EDGE);
    const again = await fromPackage(openingCode, items, key);
    expect([again.status, again.body.id, again.body.idempotentReplay]).toEqual([201, first.body.id, true]);
    expect(await requestCount()).toBe(count);
  });

  it.each([['pakette olmayan resmî kalem', 'SATIS', 'SATIS_HARCI', 1718.8], ['tanınmayan paket kodu', 'YOK_PAKET', 'BASVURMA_HARCI', 615.4]])(
    'B1 — tarife yokken resmî harç önerisi hiçbir paket koduyla kaydedilmez (%s)', async (_name, code, itemCode, amount) => {
      const count = await requestCount();
      expect((await fromPackage(code, [item(itemCode, amount)])).status).toBe(409);
      expect(await requestCount()).toBe(count);
    });

  it('B5 — tarife yokken açılan dosyada setin neden oluşmadığı yanıtta söylenir; masraf e-postası istenmese de', async () => {
    const created = await call('post', '/cases', {
      fileNumber: `YIL-${w.suffix}`, type: 'GENERAL_EXECUTION', interestType: 'YASAL', currency: 'TRY', startDate: '2027-01-01',
      creditors: [{ id: w.clientId, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil' }], dues: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: PRINCIPAL, dueDate: '2026-12-01' }],
    });
    expect(created.status).toBe(201);
    expect(created.body.openingExpenseRequest).toMatchObject({ status: 'NOT_CREATED', reasonCode: 'TARIFF_ITEM_MISSING', expenseEmailRequested: false });
    expect(created.body.openingExpenseRequest.message).toContain('2027');
    expect(await requestCount(created.body.id)).toBe(0);
  });

  it('B10 — tarife yokken okuma uçları başarı kodu dönmez; bilinmeyen aşama 400', async () => {
    const statuses = [];
    for (const url of ['/tariffs/active', '/tariffs/2027', '/tariffs/2027/export', '/fee-engine/postage-types']) statuses.push((await call('get', url)).status);
    expect(statuses).toEqual([404, 404, 404, 422]);
    expect((await call('post', '/expense-requests/calculate-preview', { principalAmount: 1000, stageCode: 'BILINMEYEN' })).status).toBe(400);
  });

  it('B3 — resmî harç, pul, tebligat ya da oran 0 girilirse tarife yazılmaz; büro tahmini 0 olabilir', async () => {
    const zeros: Array<(tariff: any) => void> = [
      (t) => { t.fixed_fees.application_fee.amount = 0; }, (t) => { t.fixed_fees.bar_stamp_fee.amount = 0; }, (t) => { t.postage.NORMAL.amount = 0; },
      (t) => { t.rate_fees.ilamsiz_pesin_harc.rate = 0; }, (t) => { t.seizure_fees.haciz_harci.amount = 0; }, (t) => { t.sale_fees.satis_harci.amount = 0; },
    ];
    for (const zero of zeros) {
      const response = await approve(zero);
      expect([response.status, response.body.code]).toEqual([400, 'TARIFF_DATA_INVALID']);
    }
    expect(fs.existsSync(path.join(dir, '2027.yaml'))).toBe(false);
    expect((await approve((t) => { t.fixed_fees.file_expense.amount = 0; t.sale_fees.ilan_gideri.amount = 0; })).status).toBe(200);
    expect((await approve()).status).toBe(200);
  });

  it('B1 — 2027 tarifesi varken geçen yılın önerisi kaydedilmez; güncel öneri ve bilinçli değişiklik kaydedilir', async () => {
    const count = await requestCount();
    for (const [code, itemCode, amount] of [[openingCode, 'BASVURMA_HARCI', 732], [openingCode, 'BASVURMA_HARCI', 615.4], ['YOK_PAKET', 'BASVURMA_HARCI', 615.4], ['HACIZ', 'HACIZ_HARCI', 500]] as const) {
      const response = await fromPackage(code, [item(itemCode, amount)]);
      expect([response.status, response.body.code]).toEqual([409, 'COST_PACKAGE_SUGGESTION_STALE']);
    }
    expect(await requestCount()).toBe(count);
    const changed = await fromPackage(openingCode, [item('BASVURMA_HARCI', BASVURMA_2027, 700)]);
    expect([changed.status, Number(changed.body.totalSuggested), Number(changed.body.totalAmount)]).toEqual([201, BASVURMA_2027, 700]);
  });

  it('B2 — kart özeti boş dosyada matrah asıl alacak kaleminden okunur', async () => {
    const id = await newCase('KALEM');
    await seedClaimItem(db, { ...w, caseId: id }, 'PRINCIPAL', PRINCIPAL, accruing('2026-12-01'));
    const response = await compute(openingCode, id);
    expect(response.status).toBe(201);
    expect(response.body.items.find((row: { itemCode: string }) => row.itemCode === 'PESIN_HARC').suggestedAmount).toBe(388.72);
  });

  it('B2 — asıl alacağı hiç kayıtlı olmayan dosyada peşin harç 0 sayılmaz: öneri eksik, açılış seti yazılmaz, UYAP hazırlığı hazır demez', async () => {
    const id = await newCase('BOS');
    const refused = await compute(openingCode, id);
    expect([refused.status, refused.body.code]).toEqual([409, 'COST_PACKAGE_PRINCIPAL_MISSING']);
    const partial = await compute(openingCode, id, { acceptIncomplete: true });
    expect(partial.body.items.map((row: { itemCode: string }) => row.itemCode)).toEqual(['BASVURMA_HARCI', 'HARC']);
    expect(partial.body.incompleteSuggestion.notCalculableItems.map((row: { itemCode: string }) => row.itemCode)).toEqual(['PESIN_HARC']);
    const opening = await call('post', `/expense-requests/case/${id}/opening`);
    expect([opening.status, opening.body.code]).toEqual([409, 'OPENING_EXPENSE_PRINCIPAL_MISSING']);
    expect(await requestCount(id)).toBe(0);
    expect((await call('get', `/expense-requests/case/${id}/opening-status`)).body.automaticCalculation).toMatchObject({ calculable: false, reasonCode: 'OPENING_EXPENSE_PRINCIPAL_MISSING' });
    const prepare = await call('post', `/cases/${id}/uyap/prepare`);
    expect([prepare.status, prepare.body.action]).toEqual([201, 'BLOCKED']);
    expect(JSON.stringify(prepare.body)).toContain('asıl alacak');
  });

  it('B4 — harç motoru takip türü yok ya da profilsizse 0 değil 422 döner; takip türü kodu profile çevrilir', async () => {
    const opening = (body: object) => call('post', '/fee-engine/calculate-opening-fees', { principalAmount: PRINCIPAL, ...body });
    expect([(await opening({})).status, (await opening({ caseType: 'NAFAKA' })).status, (await call('post', '/fee-engine/calculate', { principal: PRINCIPAL })).status]).toEqual([422, 422, 422]);
    expect((await opening({ caseType: 'ILAMSIZ', principalAmount: undefined })).status).toBe(400);
    const [byCode, byProfile] = [await opening({ caseType: 'ILAMSIZ_GENEL' }), await opening({ caseType: 'ILAMSIZ' })];
    expect(byProfile.body.total).toBeGreaterThan(BASVURMA_2027);
    expect(byCode.body).toEqual(byProfile.body);
  });

  it('B7 — resmî olduğu koddan anlaşılmayan kalemin tutarı değişmez; hangi yıla ait olduğunun bilinmediği söylenir', async () => {
    const { body } = await compute(openingCode);
    expect(body.items.find((row: { itemCode: string }) => row.itemCode === 'HARC').suggestedAmount).toBe(777.43);
    const notice = body.notices?.find((row: { code: string }) => row.code === 'AMOUNT_YEAR_UNKNOWN');
    expect(notice?.itemCodes).toEqual(['HARC']);
    expect(notice?.message).toContain('hangi yıla ait olduğu bilinmiyor');
  });

  it('B8 — satış paketinde satış harcı yoksa toplamın onu içermediği söylenir', async () => {
    const { body } = await compute(saleCode);
    expect(body.notices?.find((row: { code: string }) => row.code === 'SALE_FEE_NOT_INCLUDED')?.message).toContain('Satış Harcı');
  });

  it('B9 — 00:05 TSİ\'de yürürlükteki 2027 tarifesi geri çekilemez (süreç saati UTC olsa da)', async () => {
    expect((await call('delete', '/tariffs/2027', { basis: BASIS })).status).toBe(409);
    expect(fs.existsSync(path.join(dir, '2027.yaml'))).toBe(true);
  });

  it('dosya numarası ve "bu ay" sayısı Türkiye takvimine göredir', async () => {
    const stats = async () => (await call('get', '/cases/stats')).body.thisMonth as number;
    const before = await stats();
    const make = (name: string, createdAt: string) => db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `${name}-${w.suffix}`, clientId: w.clientId, createdAt: new Date(createdAt) } });
    await make('AY-ONCE', '2026-12-31T20:59:59Z');
    expect(await stats()).toBe(before);
    await make('AY-SONRA', '2026-12-31T21:00:00Z');
    expect(await stats()).toBe(before + 1);
    expect(JSON.stringify((await call('get', '/cases/next-file-number')).body)).toContain('2027/');
  });
});
