import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import * as nodemailer from 'nodemailer';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { addPostedPayable, createCase, createClient, createTenantWithUser, linkClient, type TenantFixture } from '../../../../test/client-currency-fixture';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeService } from '../../office/office.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { ClientStatementService } from '../client-statement.service';
import { ClientStatementReviewService } from '../client-statement-review.service';
import { ClientStatementController } from '../client-statement.controller';
import { ClientStatementNativeController } from '../client-statement-native.controller';
import { ClientStatementNativeService } from '../client-statement-native.service';
import { ClientStatementNativeMonthlyService } from '../client-statement-native-monthly.service';
import { ClientStatementMonthlyDeliveryService, CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, CLIENT_STATEMENT_DELIVERY_PORT } from '../client-statement-monthly-delivery.service';
import { ClientStatementPrismaDeliveryLedgerAdapter } from '../client-statement-prisma-delivery-ledger.adapter';
import { ClientStatementNotificationDeliveryAdapter } from '../client-statement-notification-delivery.adapter';
import { ClientStatementPdfService } from '../client-statement-pdf.service';
import { resolvePreviousMonthPeriod } from '../client-statement-monthly-period';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * YR-4b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — ekstrede tahsilatın anapara / faiz ayrımı ana faiz motoruyla doğrulanır;
 * doğrulanamayan ekstre ne ekrandan ne doğrudan istekle kesinleşir, indirilmez, gönderilmez; aylık koşu bu reddi mükerrer koşu saymaz.
 * Yalnız SMTP taşıyıcısı sahtedir; HTTP, faiz motoru, PostgreSQL, iki teslim defteri ve PDF gerçektir. Bütün kayıtlar sentetiktir.
 */
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('YR-4b requires disposable TEST_DATABASE_URL; SKIP is not acceptance');
const describeDb = url ? describe : describe.skip;
const RUN_AT = new Date('2026-11-15T12:00:00Z');
const period = resolvePreviousMonthPeriod(RUN_AT);
const body = { periodStart: period.periodStart.toISOString(), periodEnd: period.periodEnd.toISOString() };
const PAID = new Date('2026-10-11T09:00:00Z');
const START = '2026-09-01'; // ödeme gününe 40 gün: 10.000 anaparada 400,00 faiz
const CODE = 'CLIENT_STATEMENT_COLLECTION_SPLIT_UNVERIFIED';
const REASON = 'statement-collection-split-unverified';
const FLAGS = ['CLIENT_STATEMENT_MONTHLY_DELIVERY', 'CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY', 'OUTBOUND_MESSAGING_DISABLED'] as const;
type Split = readonly (readonly [string, number])[];
const RIGHT: Split = [['POST_INTEREST', 400], ['PRINCIPAL', 600]];
const WRONG: Split = [['PRINCIPAL', 1000]];

class DbIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
    if (!user?.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeDb('YR-4b — ekstrede tahsilatın anapara / faiz ayrımı doğrulanır', () => {
  jest.setTimeout(240_000);
  let db: PrismaClient, app: INestApplication, tenant: TenantFixture, lawyerId: string;
  let monthly: ClientStatementMonthlyDeliveryService;
  let seq = 0;
  const suffix = randomUUID().slice(0, 8), mail = jest.fn();
  const saved = FLAGS.map((name) => process.env[name]);
  const office = {
    getFullSmtpSettings: async () => ({ smtpHost: 'smtp.example.test', smtpUser: 'yr4b@example.test', smtpPass: 'test-only' }),
    getOfficeIdentity: async () => ({ name: 'CI YR4B' }), getSmtpSettings: async () => ({ smtpHost: 'smtp.example.test' }), getSmsSettings: async () => ({}),
    getGreetingSettings: async () => ({}), getEscalationSettings: async () => ({}), getPoaExpirySettings: async () => ({ poaExpiryNotificationEnabled: false }),
  };

  beforeAll(async () => {
    for (const name of FLAGS) delete process.env[name];
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const audit = new AuditService(db as any);
    const module = await Test.createTestingModule({
      imports: [InterestEngineModule, ErrorLogModule],
      controllers: [ClientStatementController, ClientStatementNativeController],
      providers: [
        ClientStatementService, ClientStatementReviewService, ClientStatementNativeService, ClientStatementNativeMonthlyService,
        ClientStatementMonthlyDeliveryService, ClientStatementPdfService, ClientStatementNotificationDeliveryAdapter,
        ClientStatementPrismaDeliveryLedgerAdapter, ClientNotificationService, NotificationDispatcherService, MessageTemplateService,
        { provide: PrismaService, useValue: db }, { provide: AuditService, useValue: audit }, { provide: OfficeService, useValue: office },
        { provide: OfficeApprovalService, useValue: new OfficeApprovalService(db as any, audit) },
        { provide: CLIENT_STATEMENT_DELIVERY_PORT, useExisting: ClientStatementNotificationDeliveryAdapter },
        { provide: CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, useExisting: ClientStatementPrismaDeliveryLedgerAdapter },
      ],
    }).overrideProvider(PrismaService).useValue(db).overrideGuard(AuthGuard('jwt')).useValue(new DbIdentityGuard(() => db)).compile();
    app = module.createNestApplication();
    app.useLogger(['error']);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    monthly = module.get(ClientStatementMonthlyDeliveryService);
    tenant = await createTenantWithUser(db, suffix, 'yr4b');
    lawyerId = (await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: tenant.userId, name: 'CI', surname: 'Ortak', lawyerRank: 'PARTNER' } })).id;
    await db.messageTemplate.create({
      data: { tenantId: tenant.tenantId, code: 'STATEMENT_READY', name: 'YR4B CI', channel: 'EMAIL', category: 'STATEMENT_READY', subject: '{{clientName}}', body: '{{closingBalanceLine}}' },
    });
  });
  beforeEach(() => {
    process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'true';
    delete process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY;
    mail.mockReset().mockResolvedValue({ messageId: 'test-only' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: mail });
  });
  afterAll(async () => {
    FLAGS.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
    await app?.close();
    if (tenant) {
      await db.client.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: false } });
      await db.user.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: false } });
    }
    await db?.$disconnect();
  });

  const http = (method: 'get' | 'post', path: string, data: object = {}) => {
    const call = request(app.getHttpServer())[method](path).set('x-test-user-id', tenant.userId);
    return method === 'post' ? call.send(data) : call;
  };
  const newCase = async (clientId: string) => {
    const caseId = await createCase(db, { tenantId: tenant.tenantId, clientId, userId: tenant.userId, fileNumber: `YR4B-${suffix}-${++seq}`, currency: 'TRY' });
    // Takip günü faizin başladığı gündür: işleyen faiz takip sonrasıdır ve avukat onu "Takip Sonrası Faiz" kalemiyle ekler (19-A).
    // Takip öncesi türler (INTEREST, PRE_INTEREST) motorda ayrıca borca eklenir; aynı dönem için kullanılmaz.
    await db.case.update({ where: { id: caseId }, data: { caseDate: new Date(`${START}T00:00:00Z`) } });
    const caseClientId = await linkClient(db, caseId, clientId, tenant.userId);
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    return { caseId, caseClientId };
  };
  const newClient = async () => {
    const clientId = await createClient(db, tenant.tenantId, `yr4b-${suffix}-${++seq}`, `yr4b-${suffix}-${seq}@example.test`);
    await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
    return clientId;
  };
  const claim = (caseId: string, type: string, amount: number, extra: Record<string, unknown> = {}) => seedClaimItem(db, { tenantId: tenant.tenantId, caseId }, type, amount, extra);
  const allocate = async (collectionId: string, split: Split) => {
    const { caseId, date, amount } = await db.collection.findUniqueOrThrow({ where: { id: collectionId } });
    const items = await db.claimItem.findMany({ where: { caseId } });
    await db.ledgerEntry.create({
      data: {
        tenantId: tenant.tenantId, caseId, collectionId, entryType: 'PAYMENT', status: 'CONFIRMED', amount, currency: 'TRY', entryDate: date, effectiveDate: date,
        allocations: { create: split.map(([type, value], i) => ({ claimItemId: items.find((item) => item.itemType === type)!.id, amount: value, allocationOrder: i + 1 })) },
      },
    });
  };
  /** Müvekkile ayrılmış 1.000 TL'lik tahsilat; `split` mahsup kaydıdır, null ise mahsup kaydı yoktur. */
  const pay = async (file: { caseId: string; caseClientId: string }, split: Split | null, at = PAID, amount = 1000) => {
    const key = `yr4b-${suffix}-${++seq}`;
    await addPostedPayable(db, { tenantId: tenant.tenantId, ...file, userId: tenant.userId, amount, currency: 'TRY', postedAt: at, key, ownClaimItems: true });
    const { id } = await db.collection.findFirstOrThrow({ where: { idempotencyKey: `test:ccy:${key}` } });
    if (split) await allocate(id, split);
    return id;
  };
  /** 10.000 anapara (40 günde 400,00 faiz işler) + 400 talep edilmiş faiz. */
  const seed = async (split: Split | null = RIGHT) => {
    const clientId = await newClient();
    const file = await newCase(clientId);
    await claim(file.caseId, 'PRINCIPAL', 10_000, accruing(START));
    await claim(file.caseId, 'POST_INTEREST', 400, { sortOrder: 1 });
    return { clientId, ...file, collectionId: await pay(file, split) };
  };
  const resplit = async (collectionId: string, split: Split) => {
    await db.ledgerEntry.deleteMany({ where: { collectionId } });
    await allocate(collectionId, split);
    // Mahsup kaydı belgeden önceymiş gibi: yalnız ayrımın doğruluğu ölçülsün.
    await db.ledgerEntry.updateMany({ where: { collectionId }, data: { createdAt: new Date(0) } });
  };
  const ROUTES = {
    'genel ekstre': (f: { clientId: string }) => http('post', `/client-statements/client/${f.clientId}`, body),
    'dosya ekstresi': (f: { clientId: string; caseId: string }) => http('post', `/client-statements/case/${f.caseId}`, { ...body, clientId: f.clientId }),
    'para birimi başına ekstre': (f: { clientId: string }) => http('post', `/client-statement-sets/client/${f.clientId}`, body),
  };
  const footprint = async (clientId: string) => JSON.stringify([
    await db.clientStatement.findMany({ where: { clientId }, include: { lines: { orderBy: { id: 'asc' } } }, orderBy: { id: 'asc' } }),
    await db.clientStatementNativeSet.findMany({ where: { clientId }, include: { documents: true }, orderBy: { id: 'asc' } }),
    await db.auditLog.count({ where: { tenantId: tenant.tenantId } }), await db.ledgerEntry.count({ where: { case: { clientId } } }),
  ]);
  const AYRIM = /anapara ve faiz ayrımı doğrulanamadı/, KAYITSIZ = /mahsup kaydı olmayan eski tahsilat/; // soru 50-A: eksik kayıt kendi nedenini yazar
  const refused = async (res: request.Response, clientId: string, neden = AYRIM) => {
    expect([res.status, res.body.code]).toEqual([409, CODE]);
    expect(res.body.message).toMatch(neden);
    const { displayName } = await db.client.findUniqueOrThrow({ where: { id: clientId } });
    for (const trace of ['400', '1000', '1.000', displayName!, 'YR4B']) expect(res.body.message).not.toContain(trace);
  };

  describe.each(Object.entries(ROUTES))('%s — doğrudan istek', (_name, create) => {
    it('faizi anaparaya yazılmış tahsilatta ekstre üretilmez, hiçbir kayıt yazılmaz; ayrım doğruysa üretilir', async () => {
      const f = await seed(WRONG);
      const before = await footprint(f.clientId);
      await refused(await create(f), f.clientId);
      expect(await footprint(f.clientId)).toBe(before);
      await resplit(f.collectionId, RIGHT);
      const ok = await create(f);
      expect([ok.status, ok.body.message]).toEqual([201, undefined]);
    });

    it.each<[string, Split | null]>([
      ['mahsup kaydı hiç yok', null],
      ['faiz bir kuruş eksik', [['POST_INTEREST', 399.99], ['PRINCIPAL', 600.01]]],
      ['faiz bir kuruş fazla', [['POST_INTEREST', 400.01], ['PRINCIPAL', 599.99]]],
    ])('%s → 409', async (_label, split) => {
      const f = await seed(split);
      await refused(await create(f), f.clientId, split ? AYRIM : KAYITSIZ);
    });
  });

  it('üretilen ekstre doğrulanmış ayrımı gösterir: 600 faiz dışı, 400 faiz', async () => {
    const f = await seed();
    const res = await ROUTES['genel ekstre'](f);
    expect(res.body.lines.filter((l: any) => Number(l.credit) > 0).map((l: any) => [l.lineType, Number(l.credit)]).sort())
      .toEqual([['CASE_COLLECTION_PAYABLE', 600], ['COLLECTED_CLIENT_INTEREST', 400]]);
  });

  it('masraf önce düşer, önceki ödemenin karşıladığı faiz ikinci kez beklenmez; sonraki ödeme yalnız yeni işleyen faizi taşır', async () => {
    const f = await seed(RIGHT);
    // kalan anapara 9.400 × 10 gün × %36,5 / 365 = 94,00
    await db.claimItem.updateMany({ where: { caseId: f.caseId, itemType: 'POST_INTEREST' }, data: { demandedAmount: 494 } });
    const second = await pay(f, [['POST_INTEREST', 94], ['PRINCIPAL', 906]], new Date('2026-10-21T09:00:00Z'));
    const ok = await ROUTES['genel ekstre'](f);
    expect([ok.status, ok.body.message]).toEqual([201, undefined]);
    await resplit(second, [['POST_INTEREST', 93], ['PRINCIPAL', 907]]);
    await refused(await http('post', `/client-statements/${ok.body.id}/supersede`, body), f.clientId);

    const g = await seed(null);
    await claim(g.caseId, 'EXPENSE', 700, { dueDate: new Date(`${START}T00:00:00Z`), sortOrder: 2, interestAccrualStatus: 'NO_INTEREST' });
    await allocate(g.collectionId, [['EXPENSE', 700], ['POST_INTEREST', 300]]);
    expect((await ROUTES['genel ekstre'](g)).status).toBe(201);
  });

  it('aynı gün iki ödeme: önce kaydedilen sonradan mahsup edildiyse ekstre üretilir; faiz ikisinde de sayılmışsa ya da mahsup kaydı yoksa durur', async () => {
    const f = await seed(null);
    await pay(f, RIGHT);
    await refused(await ROUTES['genel ekstre'](f), f.clientId, KAYITSIZ); // ilk ödemenin mahsup kaydı yok
    await allocate(f.collectionId, WRONG); // faiz karşılandı: tamamı anapara
    const ok = await ROUTES['genel ekstre'](f);
    expect([ok.status, ok.body.message]).toEqual([201, undefined]);
    await db.ledgerEntry.deleteMany({ where: { collectionId: f.collectionId } });
    await allocate(f.collectionId, RIGHT);
    await refused(await http('post', `/client-statements/${ok.body.id}/supersede`, body), f.clientId);
  });

  it('mahsup kaydı olmayan tahsilat faizsiz dosyada da ekstreyi durdurur; kaydı olan faizsiz dosya etkilenmez (soru 50-A)', async () => {
    const file = async (seedItems: (caseId: string) => Promise<unknown>) => {
      const clientId = await newClient();
      const c = await newCase(clientId);
      await seedItems(c.caseId);
      return { clientId, ...c, collectionId: await pay(c, null) };
    };
    const faizsiz = await file((id) => claim(id, 'PRINCIPAL', 10_000, INTEREST_FREE));
    await refused(await ROUTES['genel ekstre'](faizsiz), faizsiz.clientId, KAYITSIZ);
    await allocate(faizsiz.collectionId, [['PRINCIPAL', 1000]]);
    expect((await ROUTES['genel ekstre'](faizsiz)).status).toBe(201);
    for (const items of [async () => undefined, (id: string) => claim(id, 'PRINCIPAL', 10_000)]) {
      const f = await file(items);
      await refused(await ROUTES['genel ekstre'](f), f.clientId, KAYITSIZ);
    }
  });

  it('yalnız etkilenen ekstre durur: başka dosya, başka müvekkil ve başka dönem engellenmez', async () => {
    const f = await seed(WRONG);
    const clean = await newCase(f.clientId);
    await claim(clean.caseId, 'PRINCIPAL', 10_000, INTEREST_FREE);
    await pay(clean, [['PRINCIPAL', 1000]]);
    expect((await ROUTES['dosya ekstresi']({ clientId: f.clientId, caseId: clean.caseId })).status).toBe(201);
    await refused(await ROUTES['dosya ekstresi'](f), f.clientId);
    const other = await newClient();
    await linkClient(db, f.caseId, other, tenant.userId, 'ORTAK_ALACAKLI');
    expect((await ROUTES['dosya ekstresi']({ clientId: other, caseId: f.caseId })).status).toBe(201);
    const next = { periodStart: '2026-11-01T00:00:00.000Z', periodEnd: '2026-11-30T23:59:59.999Z' };
    expect((await http('post', `/client-statements/client/${f.clientId}`, next)).status).toBe(201);
  });

  it.each([['genel ekstre', 'client-statements'], ['para birimi başına ekstre', 'client-statement-sets']] as const)('%s: eski belge yenilenemez, olduğu gibi kalır ve ekranda okunur', async (name, root) => {
    const f = await seed();
    const { id } = (await ROUTES[name](f)).body;
    await resplit(f.collectionId, WRONG);
    const before = await footprint(f.clientId);
    await refused(await http('post', `/${root}/${id}/supersede`, body), f.clientId);
    expect(await footprint(f.clientId)).toBe(before);
    expect([(await http('get', `/${root}/${id}`)).status]).toEqual([200]);
  });

  it('para birimi başına eski belge indirilmez; belgeden sonra tamamlanan mahsup da belgeyi bayatlatır', async () => {
    const f = await seed();
    const { id } = (await ROUTES['para birimi başına ekstre'](f)).body;
    const pdf = () => http('get', `/client-statement-sets/${id}/pdf/TRY`);
    expect((await pdf()).status).toBe(200);
    await resplit(f.collectionId, WRONG);
    const refusal = await pdf();
    expect([refusal.status, refusal.body.code]).toEqual([409, CODE]);
    expect(refusal.body.message).toMatch(/indirilemez/);
    await resplit(f.collectionId, RIGHT);
    expect((await pdf()).status).toBe(200);
    await db.ledgerEntry.updateMany({ where: { collectionId: f.collectionId }, data: { createdAt: new Date() } });
    expect((await pdf()).status).toBe(409);
  });

  const run = async (clientId: string) => (await monthly.runMonthlyDelivery(RUN_AT, { tenantId: tenant.tenantId, clientId })).targets;
  const tasks = (clientId: string) => db.task.findMany({ where: { tenantId: tenant.tenantId, clientId }, select: { title: true, description: true, status: true } });
  const retry = async (path: string) => {
    const res = await http('post', path, { confirmed: true }); // S34 (A): gönderim avukatın açık onayıyla
    return [res.status, res.body.target?.outcome, res.body.target?.reason];
  };

  it('aylık koşu yeni reddi mükerrer koşu saymaz: ekstre üretilmez, e-posta gitmez, dönem başına tek görev kalır; düzelince bir kez gönderir', async () => {
    const f = await seed(WRONG);
    for (let i = 0; i < 2; i += 1) {
      const targets = await run(f.clientId);
      expect(targets).toEqual([{ tenantId: tenant.tenantId, clientId: f.clientId, outcome: 'RECONCILIATION_REQUIRED', statementSource: 'NONE', reason: REASON,
        periodKey: period.periodKey, skipTrace: i ? 'ALREADY_RECORDED' : 'CREATED' }]);
    }
    expect(mail).not.toHaveBeenCalled();
    expect(await db.clientStatement.count({ where: { clientId: f.clientId } })).toBe(0);
    const [task, ...others] = await tasks(f.clientId);
    expect([task.status, others.length]).toEqual(['PENDING', 0]);
    expect(task.description).toContain('GÖNDERİLMEDİ');
    for (const trace of [f.caseId, f.collectionId, '400', '1000', '@example.test']) expect(`${task.title} ${task.description}`).not.toContain(trace);
    await resplit(f.collectionId, RIGHT);
    // S34 (A): koşu üretir, avukat onaylayınca bir kez gider.
    expect((await run(f.clientId))[0].outcome).toBe('SKIPPED_AWAITING_APPROVAL');
    expect(mail).not.toHaveBeenCalled();
    const { statementId } = await db.clientStatementDeliveryLedger.findFirstOrThrow({ where: { clientId: f.clientId } });
    expect((await retry(`/client-statements/${statementId}/monthly-delivery/retry`))[1]).toBe('DELIVERED');
    expect(mail).toHaveBeenCalledTimes(1);
  });

  describe.each<[string, object]>([
    ['dağıtımı sonradan ters çevrilmiş', { status: 'REVERSED' }],
    ['dağıtımı sonradan iptal edilmiş', { status: 'CANCELLED' }],
    ['tahsilatı sonradan geri alınıp elle düzeltmeye bırakılmış', { manualReversalRequiredAt: new Date(Date.now() + 60_000) }],
  ])('%s belge', (_label, data) => {
    const invalidate = (collectionId: string) => db.collectionDisposition.update({ where: { collectionId }, data: data as never });

    it('para birimi başına belge indirilmez', async () => {
      const f = await seed();
      const { id } = (await ROUTES['para birimi başına ekstre'](f)).body;
      const pdf = () => http('get', `/client-statement-sets/${id}/pdf/TRY`);
      expect((await pdf()).status).toBe(200);
      await resplit(f.collectionId, WRONG);
      expect((await pdf()).status).toBe(409);
      await invalidate(f.collectionId);
      const refusal = await pdf();
      expect([refusal.status, refusal.body.code]).toEqual([409, CODE]);
    });

    it('genel ekstre gönderilmez; ekstre ve teslim kaydı değişmez', async () => {
      const f = await seed();
      const { id } = (await ROUTES['genel ekstre'](f)).body;
      mail.mockRejectedValueOnce(Object.assign(new Error('kesin ret'), { responseCode: 550 }));
      await run(f.clientId);
      await db.clientStatementDeliveryLedger.updateMany({ where: { statementId: id }, data: { nextRetryAt: new Date(0) } });
      await invalidate(f.collectionId);
      mail.mockClear();
      const before = await footprint(f.clientId);
      expect(await retry(`/client-statements/${id}/monthly-delivery/retry`)).toEqual([201, 'RECONCILIATION_REQUIRED', REASON]);
      expect(await footprint(f.clientId)).toBe(before);
      expect(mail).not.toHaveBeenCalled();
    });

    it('para birimi başına belge gönderilmez', async () => {
      process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY = 'true';
      const f = await seed();
      const { id } = (await ROUTES['para birimi başına ekstre'](f)).body;
      await invalidate(f.collectionId);
      expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: REASON });
      expect(await db.clientStatementNativeDelivery.count({ where: { setId: id } })).toBe(0);
      expect(mail).not.toHaveBeenCalled();
    });
  });

  it('belgeden önce geçersiz kalmış dağıtım belgede yoktur, belgeyi durdurmaz; satırının kaydı silinmiş ekstre gönderilmez', async () => {
    const f = await seed();
    const old = await newCase(f.clientId);
    await claim(old.caseId, 'PRINCIPAL', 10_000, accruing(START));
    await db.collectionDisposition.update({ where: { collectionId: await pay(old, [['PRINCIPAL', 1000]]) }, data: { manualReversalRequiredAt: new Date('2026-10-12T00:00:00Z') } });
    const set = await ROUTES['para birimi başına ekstre'](f);
    expect([set.status, set.body.message]).toEqual([201, undefined]);
    expect((await http('get', `/client-statement-sets/${set.body.id}/pdf/TRY`)).status).toBe(200);

    const statement = (await ROUTES['genel ekstre'](f)).body;
    const service = app.get(ClientStatementService);
    const scope = { tenantId: tenant.tenantId, clientId: f.clientId, caseId: null, periodStart: period.periodStart, periodEnd: period.periodEnd, documentAt: new Date(), statementId: statement.id };
    expect(await service.collectionSplitVerified(scope)).toBe(true);
    await db.collectionDispositionLine.deleteMany({ where: { disposition: { collectionId: f.collectionId } } });
    expect(await service.collectionSplitVerified(scope)).toBe(false);
  });

  it('yenilenmesi gerekebilecek ekstreler listesi ayrımı doğrulanamayan dosya, genel ve para birimi başına belgeyi nedeniyle gösterir; yalnız okur', async () => {
    const f = await seed();
    const ids: string[] = [];
    for (const name of ['dosya ekstresi', 'genel ekstre', 'para birimi başına ekstre'] as const) ids.push((await ROUTES[name](f)).body.id);
    const other = await seed();
    await ROUTES['genel ekstre'](other);
    const listed = async (clientId: string) => {
      const res = await http('get', `/client-statements/review/affected?clientId=${clientId}`);
      expect(res.status).toBe(200);
      return res.body.items.map((row: any) => [row.kind, row.id, row.reasons]);
    };
    expect(await listed(f.clientId)).toEqual([]);
    await resplit(f.collectionId, WRONG);
    const before = await footprint(f.clientId);
    const rows = ['CASE', 'CLIENT', 'CURRENCY_SET'].map((kind, i) => [kind, ids[i], ['COLLECTION_SPLIT_UNVERIFIED']]);
    expect((await listed(f.clientId)).sort()).toEqual(rows);
    expect(await listed(other.clientId)).toEqual([]);
    expect(await footprint(f.clientId)).toBe(before);
    await resplit(f.collectionId, RIGHT);
    expect(await listed(f.clientId)).toEqual([]);
    await db.collectionDisposition.update({ where: { collectionId: f.collectionId }, data: { manualReversalRequiredAt: new Date(Date.now() + 60_000) } });
    expect((await listed(f.clientId)).sort()).toEqual(rows);
  });

  it('gerçek mükerrer koşu eskisi gibi mükerrer sayılır', async () => {
    const f = await seed();
    const service = app.get(ClientStatementService);
    const spy = jest.spyOn(service, 'createClientLevel').mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409 }));
    try {
      expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'SKIPPED_DUPLICATE_RUN' });
    } finally { spy.mockRestore(); }
    expect(await tasks(f.clientId)).toEqual([]);
  });

  it('aylık koşu ve yetkili tekrarı, ayrımı doğrulanamayan eski genel ekstreyi göndermez; ekstre ve teslim kaydı değişmez', async () => {
    const f = await seed();
    const { id } = (await ROUTES['genel ekstre'](f)).body;
    mail.mockRejectedValueOnce(Object.assign(new Error('kesin ret'), { responseCode: 550 }));
    await run(f.clientId);
    await db.clientStatementDeliveryLedger.updateMany({ where: { statementId: id }, data: { nextRetryAt: new Date(0) } });
    await resplit(f.collectionId, WRONG);
    mail.mockClear();
    const state = async () => JSON.stringify([await footprint(f.clientId), await db.clientStatementDeliveryLedger.findMany({ where: { statementId: id } })]);
    const before = await state();
    expect(await retry(`/client-statements/${id}/monthly-delivery/retry`)).toEqual([201, 'RECONCILIATION_REQUIRED', REASON]);
    expect(await state()).toBe(before);
    expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: REASON, skipTrace: 'CREATED' });
    expect(mail).not.toHaveBeenCalled();
  });

  it('para birimi başına aylık belge: eski set gitmez, yeni set üretilmez; ret mükerrer ya da olağan arıza sayılmaz', async () => {
    process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY = 'true';
    const f = await seed();
    const { id } = (await ROUTES['para birimi başına ekstre'](f)).body;
    await resplit(f.collectionId, WRONG);
    expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: REASON, skipTrace: 'CREATED' });
    expect(await db.clientStatementNativeDelivery.count({ where: { setId: id } })).toBe(0);
    const fresh = await seed(WRONG);
    expect(await app.get(ClientStatementNativeMonthlyService).process(tenant.tenantId, fresh.clientId, period, RUN_AT))
      .toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', statementSource: 'NONE', reason: REASON, periodKey: period.periodKey });
    expect(mail).not.toHaveBeenCalled();
  });
});
