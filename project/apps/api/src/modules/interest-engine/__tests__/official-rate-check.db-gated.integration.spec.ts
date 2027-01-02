import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appointFinanceManager } from '../../../../test/finance-access';
import { reeskontAvansPage, ttk1530Page } from '../../../../test/official-rate-page-html';
import { onayliOranSil } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { fetchWithTimeout } from '../../../common/fetch-with-timeout.util';
import { RateScheduleService } from '../rate-schedule.service';
import { RateSyncService } from '../rate-sync.service';
import { RateProposalService } from '../rates/rate-proposal.service';
import { TTK_1530_PAGE } from '../rates/ttk-1530-rate-table';

jest.mock('../../../common/fetch-with-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));

/**
 * S3-B, S29 — resmî kaynak denetleyicisi TCMB sayfalarını SAHTE sunucudan (127.0.0.1) okur; gerçek HTTP yanıtı, gerçek ayrıştırıcı, gerçek
 * PostgreSQL. Gerçek TCMB adresine istek atılmaz. Denetleyici yalnız aday yazar.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('OFFICIAL-RATE-CHECK DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const REAL_TIMERS = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;
type Page = { status?: number; type?: string; body: string; location?: string };

describeDb('resmî kaynak denetleyicisi (sahte sunucu + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let server: Server;
  let pages: { tcmb: Page; ttk: Page };
  let officeId: string;
  let tenantId: string;
  let ownerId: string;
  let hits: string[];
  const tenants: string[] = [];
  const report = jest.fn().mockResolvedValue(undefined);
  const saved = { flag: process.env.OFFICIAL_RATE_CHECK_ENABLED, key: process.env.TCMB_EVDS_API_KEY };
  const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };

  const proposals = () => new RateProposalService(db as never, new RateScheduleService(db as never));
  const check = (today: string): Promise<number> => {
    jest.useFakeTimers({ now: new Date(`${today}T09:00:00Z`), doNotFake: [...REAL_TIMERS] });
    return new RateSyncService(db as never, proposals(), { report } as never).syncRatesForTenant(officeId);
  };
  const pending = async () => (await db.rateProposal.findMany({ where: { tenantId: officeId, status: 'BEKLIYOR' }, orderBy: [{ kind: 'asc' }, { validFrom: 'asc' }] }))
    .map((row) => [row.kind, row.validFrom.toISOString().slice(0, 10), row.validTo.toISOString().slice(0, 10), Number(row.annualRate ?? row.amount)]);
  const warning = (): string => report.mock.calls[report.mock.calls.length - 1][0].error.message;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    server = createServer((req, res) => {
      hits.push(req.url!);
      const page = req.url === '/ttk' ? pages.ttk : pages.tcmb;
      res.writeHead(page.status ?? 200, { 'content-type': page.type ?? 'text/html; charset=utf-8', ...(page.location ? { location: page.location } : {}) });
      res.end(page.body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    (fetchWithTimeout as jest.Mock).mockImplementation((url: string, init: RequestInit) => fetch(`${origin}${url === TTK_1530_PAGE ? '/ttk' : '/tcmb'}`, init));
  });
  beforeEach(async () => {
    process.env.OFFICIAL_RATE_CHECK_ENABLED = 'true';
    delete process.env.TCMB_EVDS_API_KEY;
    pages = { tcmb: { body: reeskontAvansPage() }, ttk: { body: ttk1530Page() } };
    hits = [];
    report.mockClear();
    tenantId = `test-orandenet-${randomUUID().slice(0, 8)}`;
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    ownerId = (await db.user.create({ data: { tenantId, email: `${tenantId}@example.test`, name: 'Sentetik', surname: 'Sahip', role: 'USER', passwordHash: 'x' } as never })).id;
    await appointFinanceManager(db, tenantId, ownerId);
  });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    restore('OFFICIAL_RATE_CHECK_ENABLED', saved.flag);
    restore('TCMB_EVDS_API_KEY', saved.key);
    await new Promise((resolve) => server.close(resolve));
    await onayliOranSil(db, tenants);
    await db.permissionGrant.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  it('varsayılan kapalıdır: sunucuya hiç istek gitmez, aday ve belge yazılmaz', async () => {
    delete process.env.OFFICIAL_RATE_CHECK_ENABLED;
    expect(await check('2027-01-02')).toBe(0);
    expect(hits).toEqual([]);
    expect(await db.rateSourceDocument.count({ where: { tenantId: officeId } })).toBe(0);
  });

  it('1 Ocak: 2027 avans ve kanuni faiz ADAY olur (37,75; 36,75 × 0,80 = 29,40); oran tablosuna yazılmaz, sayfa belge olarak saklanır', async () => {
    expect(await check('2027-01-01')).toBe(2);
    expect(await pending()).toEqual([
      ['COMMERCIAL_AVANS_3095_2_2', '2027-01-01', '2027-06-30', 0.3775],
      ['LEGAL_3095', '2027-01-01', '2027-06-30', 0.294],
    ]);
    expect(await db.rateSchedule.count({ where: { tenantId: officeId } })).toBe(0);
    expect(warning()).toMatch(/2 yeni resmî oran adayı onay bekliyor.*onaylı avans faizi oranı yok/s);
    const [document] = await db.rateSourceDocument.findMany({ where: { tenantId: officeId } });
    expect(document.sha256).toBe(createHash('sha256').update(pages.tcmb.body).digest('hex'));
    expect(document).toMatchObject({ mimeType: 'text/html', sourceUrl: expect.stringContaining('tcmb.gov.tr') });
    // Ertesi gün sayfanın başka yeri değişse de aynı aday ve ikinci belge yazılmaz
    pages.tcmb.body += '<!-- gün -->';
    expect(await check('2027-01-02')).toBe(0);
    expect(await db.rateSourceDocument.count({ where: { tenantId: officeId } })).toBe(1);
  });

  it('31 Aralık günü sayfa henüz kesin sayılmaz: 2027 adayı çıkmaz', async () => {
    await check('2026-12-31');
    expect((await pending()).filter(([, from]) => String(from) >= '2027')).toEqual([]);
  });

  it('oran sonradan düzeltilirse eski aday geçersizleşir; reddedilen değer yeniden önerilmez', async () => {
    await check('2027-01-01');
    pages.tcmb.body = reeskontAvansPage(['2026-12-31', 30, 31]);
    expect(await check('2027-01-05')).toBe(2);
    expect((await pending()).map((row) => row[3])).toEqual([0.31, 0.24]);
    expect(await db.rateProposal.count({ where: { tenantId: officeId, status: 'GECERSIZ' } })).toBe(2);
    const ids = (await db.rateProposal.findMany({ where: { tenantId: officeId, status: 'BEKLIYOR', kind: 'LEGAL_3095' } })).map((row) => row.id);
    await proposals().reject({ id: ownerId, tenantId }, ids, 'Sentetik ret');
    expect(await check('2027-01-06')).toBe(0);
    expect((await pending()).map((row) => row[0])).toEqual(['COMMERCIAL_AVANS_3095_2_2']);
  });

  it('kişinin hazırladığı adaya dokunmaz: farklı değer yan yana görünür', async () => {
    const [candidate] = await db.rateProposal.findMany({ where: { tenantId: officeId } });
    expect(candidate).toBeUndefined();
    const document = await proposals().addDocument({ id: ownerId, tenantId }, { originalname: 'b.pdf', buffer: Buffer.from('%PDF-1.4 sentetik') });
    jest.useFakeTimers({ now: new Date('2027-01-01T09:00:00Z'), doNotFake: [...REAL_TIMERS] });
    await proposals().prepareManual({ id: ownerId, tenantId }, {
      kind: 'COMMERCIAL_AVANS_3095_2_2' as never, year: 2027, half: 1, decemberPercent: 40, seenOn: '2026-12-31', sourceUrl: 'https://www.tcmb.gov.tr/x', reason: 'elle', documentId: document.id,
    });
    await check('2027-01-01');
    expect((await pending()).filter(([kind]) => kind === 'COMMERCIAL_AVANS_3095_2_2').map((row) => row[3]).sort()).toEqual([0.3775, 0.4]);
  });

  it('yeni TTK m.1530 ilanı oran ve asgari giderim olarak iki ayrı aday verir; ilan yoksa önceki yılın değeri aday olmaz', async () => {
    await check('2027-01-02');
    expect((await pending()).filter(([kind]) => String(kind).startsWith('TTK'))).toEqual([]);
    pages.ttk.body = ttk1530Page([2027, 40.5, 2777.43]);
    expect(await check('2027-01-05')).toBe(2);
    expect((await pending()).filter(([kind]) => String(kind).startsWith('TTK'))).toEqual([
      ['TTK_1530', '2027-01-01', '2027-12-31', 0.405], ['TTK_1530_ASGARI_GIDERIM', '2027-01-01', '2027-12-31', 2777.43],
    ]);
  });

  it.each<[string, () => void, RegExp]>([
    ['hata kodu', () => { pages.tcmb = { status: 503, body: 'x' }; }, /beklenen yanıtı vermedi \(503\)/],
    ['yönlendirme (izlenmez)', () => { pages.tcmb = { status: 302, body: '', location: '/ttk' }; }, /beklenen yanıtı vermedi \(302\)/],
    ['HTML olmayan yanıt', () => { pages.tcmb = { type: 'application/json', body: '{}' }; }, /beklenen yanıtı vermedi/],
    ['aşırı büyük yanıt', () => { pages.tcmb.body += ' '.repeat(2 * 1024 * 1024 + 1); }, /beklenenden büyük/],
    ['tablosuz sayfa', () => { pages.tcmb.body = '<html></html>'; }, /tablosu bulunamadı/],
    ['geçmiş oranı değişmiş sayfa', () => { pages.tcmb.body = pages.tcmb.body.replace('36,75', '35,75'); }, /tarihçeyle uyuşmuyor/],
  ])('%s: o kaynaktan aday çıkmaz, öteki kaynak durmaz', async (_name, breakPage, message) => {
    pages.ttk.body = ttk1530Page([2027, 40.5, 2777.43]);
    breakPage();
    expect(await check('2027-01-05')).toBe(2);
    expect((await pending()).map((row) => row[0])).toEqual(['TTK_1530', 'TTK_1530_ASGARI_GIDERIM']);
    expect(warning()).toMatch(message);
    expect(warning()).not.toMatch(/https?:|<html>/);
  });
});
