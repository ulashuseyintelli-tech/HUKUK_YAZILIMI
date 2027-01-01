/**
 * S40-A — portal yazışmasındaki ve bekleyen belge listesindeki mali metin, müvekkilin mali iznine bağlıdır. Dosyada görevli ama mali izni
 * olmayan kişi iletinin varlığını, gönderenini ve tarihini görür; metnini, önizlemesini, belge adını ve açıklamasını görmez. Mali olmayan
 * ileti, izinli kişi ve müvekkilin kendi ekranı değişmez.
 *
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir, mali izin kuralı açıktır.
 */
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CLIENT_FINANCE_HIDDEN_NOTICE, CLIENT_FINANCE_SCOPE_DENIED } from '../../work-scope-permission/client-finance-scope';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { PortalAuthGuard } from '../portal-auth.guard';
import { PortalController } from '../portal.controller';
import { PortalService } from '../portal.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Portal mali metin testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

const MONEY = 'Tahsil edilen 777,43 TL hesabıma ne zaman geçer?';
const OFFICE_MONEY = 'Kalan borç 777,43 TL olarak hesaplandı.';
const PLAIN = 'Duruşma günü belli oldu mu?';
/** Yanıtın hiçbir yerinde bulunmamalı: tutar ve mali metnin sözcükleri. */
const LEAK = /777|tahsil|kalan bor|dekont/i;

dbDescribe('S40-A — portal mali metni müvekkilin mali iznine bağlıdır (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaService;
  let app: INestApplication;
  let tenantId: string;
  let clientId: string;
  let otherClientId: string;
  let permitted: string;
  let clerk: string;
  const ids: Record<string, string> = {};
  const savedRoot = process.env.HUKUK_DATA_ROOT;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hy-s40-portal-')));
  const CONTENT = '%PDF-1.4 sentetik dekont 777,43 TL';

  const user = async (key: string, role: 'ADMIN' | 'USER') =>
    (await db.user.create({ data: { tenantId, role, email: `${key}-${randomUUID()}@example.test`, name: 'Sentetik', surname: key } })).id;
  const mkClient = async (displayName: string) =>
    (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: displayName, displayName, hasPortalAccess: true } })).id;
  let tick = Date.parse('2026-01-01T09:00:00Z');
  const message = async (owner: string, senderType: 'CLIENT' | 'OFFICE', content: string, caseId?: string) =>
    (await db.portalMessage.create({ data: {
      clientId: owner, tenantId, caseId, senderType, senderId: owner, senderName: 'Sentetik Gönderen', content, createdAt: new Date((tick += 1000)),
    } })).id;
  const document = async (title: string, fileName: string, description?: string) =>
    (await db.portalDocument.create({ data: {
      tenantId, clientId, type: 'DIGER', title, description, fileName, filePath: join(root, 'portal-documents', tenantId, 'sentetik.pdf'), fileSize: 24, mimeType: 'application/pdf', createdAt: new Date((tick += 1000)),
    } })).id;
  const get = (who: string, path: string) => http(app.getHttpServer()).get(`/portal${path}`).set('x-test-actor-id', who);
  const asClient = (path: string) => http(app.getHttpServer()).get(`/portal${path}`).set('x-test-client-id', clientId);

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    tenantId = `s40-portal-${randomUUID()}`;
    await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik büro' } });
    process.env.HUKUK_DATA_ROOT = root;
    mkdirSync(join(root, 'portal-documents', tenantId), { recursive: true });
    writeFileSync(join(root, 'portal-documents', tenantId, 'sentetik.pdf'), CONTENT);
    clientId = await mkClient('Birinci');
    otherClientId = await mkClient('İkinci');
    permitted = await user('izinli', 'USER');
    clerk = await user('izinsiz', 'ADMIN');
    const caseId = (await db.case.create({ data: { tenantId, clientId, type: 'GENERAL_EXECUTION', fileNumber: `S40-${randomUUID()}` } })).id;
    for (const owner of [clientId, otherClientId]) await db.caseClient.create({ data: { caseId, clientId: owner } });
    for (const userId of [permitted, clerk]) {
      const member = await db.staffMember.create({ data: { tenantId, userId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'SEKRETER' } as never });
      await db.caseStaff.create({ data: { caseId, staffMemberId: member.id, roleOnCase: 'KONTROL', canView: true } });
    }
    await grantClientFinance(db, tenantId, permitted, clientId);
    await grantClientFinance(db, tenantId, clerk, otherClientId); // başka müvekkilin izni bu müvekkili açmaz
    ids.plain = await message(clientId, 'CLIENT', PLAIN);
    ids.office = await message(clientId, 'OFFICE', OFFICE_MONEY, caseId);
    ids.money = await message(clientId, 'CLIENT', MONEY, caseId);
    ids.other = await message(otherClientId, 'CLIENT', MONEY);
    ids.docPlain = await document('Kimlik', 'kimlik.pdf');
    ids.docTitle = await document('777,43 TL dekont', 'belge-1.pdf', 'Açıklama');
    ids.docFile = await document('Evrak', 'banka-dekontu-777,43-TL.PDF');
    ids.docNote = await document('Evrak', 'evrak.pdf', 'Tahsilat 777,43 TL');

    const identity = { canActivate(context: any) {
      const req = context.switchToHttp().getRequest();
      if (req.headers['x-test-client-id']) req.portalUser = { id: 'sentetik-portal', clientId: req.headers['x-test-client-id'], tenantId };
      else if (req.headers['x-test-actor-id']) req.user = { id: req.headers['x-test-actor-id'], tenantId, role: 'ADMIN', name: 'Sentetik Personel' };
      else throw new UnauthorizedException();
      return true;
    } };
    const audit = new AuditService(db);
    const service = new PortalService(db, {} as any, audit, new OfficeApprovalService(db, audit), {} as any, {} as any);
    const module = await Test.createTestingModule({ controllers: [PortalController], providers: [
      { provide: PortalService, useValue: service }, { provide: ClientFinancialDisclosurePortalService, useValue: {} },
    ] }).overrideGuard(PortalAuthGuard).useValue(identity).overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
    if (savedRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = savedRoot;
    rmSync(root, { recursive: true, force: true });
    const where = { tenantId };
    await db.portalMessage.deleteMany({ where });
    await db.portalDocument.deleteMany({ where });
    await db.caseStaff.deleteMany({ where: { case: where } });
    await db.caseClient.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: tenantId } });
    await db.$disconnect();
  });

  it('yazışma: izinsiz görevli mali iletinin metnini göremez; sırası, göndereni ve mali olmayan ileti kalır', async () => {
    const res = await get(clerk, `/admin/messages/${clientId}`).expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(res.body.messages.map((row: any) => [row.id, row.senderType, row.content, row.contentHidden])).toEqual([
      [ids.plain, 'CLIENT', PLAIN, undefined],
      [ids.office, 'OFFICE', CLIENT_FINANCE_HIDDEN_NOTICE, true],
      [ids.money, 'CLIENT', CLIENT_FINANCE_HIDDEN_NOTICE, true],
    ]);
    const older = await get(clerk, `/admin/messages/${clientId}?before=${ids.money}`).expect(200);
    expect(JSON.stringify(older.body)).not.toMatch(LEAK);
    expect(older.body.messages).toHaveLength(2);
  });

  it('müvekkil listesi: önizleme metni gizlidir, okunmamış sayısı aynıdır; izinli olduğu öteki müvekkilin önizlemesi açıktır', async () => {
    const res = await get(clerk, '/admin/messages/clients').expect(200);
    const row = (id: string) => res.body.find((item: any) => item.id === id);
    expect(JSON.stringify(row(clientId))).not.toMatch(LEAK);
    expect(row(clientId)).toMatchObject({ unreadCount: 2, lastMessage: { content: CLIENT_FINANCE_HIDDEN_NOTICE, contentHidden: true, senderType: 'CLIENT' } });
    expect(row(otherClientId).lastMessage).toEqual({ content: MONEY, createdAt: expect.any(String), senderType: 'CLIENT' });
  });

  it('bekleyen belgeler: başlık, açıklama ya da dosya adından biri mali ise üçü de genel metne döner; uzantı kalır', async () => {
    const res = await get(clerk, '/admin/documents/pending').expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    const shown = (id: string) => { const { title, description, fileName, contentHidden } = res.body.find((doc: any) => doc.id === id); return [title, description, fileName, contentHidden]; };
    expect(shown(ids.docPlain)).toEqual(['Kimlik', null, 'kimlik.pdf', undefined]);
    for (const id of [ids.docTitle, ids.docFile, ids.docNote]) expect(shown(id)).toEqual([CLIENT_FINANCE_HIDDEN_NOTICE, null, 'belge.pdf', true]);
  });

  it('belge içeriği: listede adı gizlenen belge açılmaz; mali olmayan belge, izinli kişi ve müvekkilin kendi indirmesi değişmez', async () => {
    const open = (who: string, id: string) => get(who, `/admin/documents/${id}/content`);
    for (const id of [ids.docTitle, ids.docFile, ids.docNote]) {
      const denied = await open(clerk, id);
      expect([denied.status, denied.body]).toEqual([403, expect.objectContaining(CLIENT_FINANCE_SCOPE_DENIED)]);
      expect(JSON.stringify(denied.body)).not.toMatch(LEAK);
      expect((await open(permitted, id).expect(200)).body.toString()).toBe(CONTENT);
      expect((await asClient(`/documents/${id}/download`).expect(200)).body.toString()).toBe(CONTENT);
    }
    expect((await open(clerk, ids.docPlain).expect(200)).body.toString()).toBe(CONTENT);
    await open(clerk, 'bulunmayan-belge').expect(404);
  });

  it('belge kararı: yanıt belgenin adını, açıklamasını ve dosya adını taşımaz', async () => {
    const decide = (id: string, action: string, body: object) => http(app.getHttpServer()).post(`/portal/admin/documents/${id}/${action}`).set('x-test-actor-id', clerk).send(body);
    const [first, second] = [await document('777,43 TL dekont', 'dekont-1.pdf'), await document('777,43 TL dekont', 'dekont-2.pdf')];
    expect((await decide(first, 'approve', {}).expect(201)).body).toEqual({ success: true });
    expect((await decide(second, 'reject', { clientRejectionReason: 'Belge okunmuyor.' }).expect(201)).body).toEqual({ success: true });
    const again = await decide(first, 'approve', {}).expect(409);
    expect(JSON.stringify(again.body)).not.toMatch(LEAK);
    await db.portalNotification.deleteMany({ where: { clientId } });
  });

  it('izinli kişinin ve müvekkilin gördüğü değişmez, yanıta yeni alan eklenmez', async () => {
    const office = await get(permitted, `/admin/messages/${clientId}`).expect(200);
    const mine = await asClient('/messages').expect(200);
    for (const rows of [office.body.messages, mine.body]) {
      expect(rows.map((row: any) => row.content)).toEqual([PLAIN, OFFICE_MONEY, MONEY]);
      for (const row of rows) expect(Object.keys(row).sort()).toEqual(['content', 'createdAt', 'id', 'isRead', 'senderName', 'senderType']);
    }
    const list = await get(permitted, '/admin/messages/clients').expect(200);
    expect(list.body.find((item: any) => item.id === clientId).lastMessage).toEqual({ content: MONEY, createdAt: expect.any(String), senderType: 'CLIENT' });
    const docs = await get(permitted, '/admin/documents/pending').expect(200);
    expect(docs.body.map((doc: any) => [doc.title, doc.fileName, doc.description, 'contentHidden' in doc])).toEqual([
      ['Kimlik', 'kimlik.pdf', null, false], ['777,43 TL dekont', 'belge-1.pdf', 'Açıklama', false],
      ['Evrak', 'banka-dekontu-777,43-TL.PDF', null, false], ['Evrak', 'evrak.pdf', 'Tahsilat 777,43 TL', false],
    ]);
  });

  it('bitişik, alt çizgili ya da noktalı kuruşlu belge adı da mali sayılır; mali olmayan ad açık kalır', async () => {
    const hidden = ['Hesap_Ozeti_777.43.pdf', 'hesap-ozeti.pdf', 'HesapOzeti.pdf', 'BankaDekontu777.43.pdf', 'GarantiDekont.pdf', 'EFTDekontu.pdf', 'Banka_Hesap_Hareketleri.pdf', '777.43.pdf'];
    const open = ['Kimlik_Fotokopisi.pdf', 'VekaletnameSureti.pdf', 'Tebligat_12.05.2026.pdf', 'Tutanak-2025.11.pdf'];
    const rows = new Map<string, string>();
    for (const name of [...hidden, ...open]) rows.set(await document(name, name), name); // başlık yazılmazsa başlık da dosya adıdır
    const shownTo = async (who: string) => (await get(who, '/admin/documents/pending').expect(200)).body.filter((doc: any) => rows.has(doc.id));
    const seen = await shownTo(clerk);
    expect(seen.map((doc: any) => [rows.get(doc.id), doc.title, doc.fileName, doc.contentHidden])).toEqual([
      ...hidden.map((name) => [name, CLIENT_FINANCE_HIDDEN_NOTICE, 'belge.pdf', true]), ...open.map((name) => [name, name, name, undefined]),
    ]);
    expect((await shownTo(permitted)).map((doc: any) => doc.fileName)).toEqual([...hidden, ...open]);
  });

  it('okundu: metni gizli iletide kayıt yazılmaz ve neden açıkça söylenir; izinli kişi ve mali olmayan ileti eskisi gibidir', async () => {
    const read = (who: string, id: string) => http(app.getHttpServer()).post(`/portal/admin/messages/${clientId}/${id}/read`).set('x-test-actor-id', who);
    const state = async (id: string) => [(await db.portalMessage.findUniqueOrThrow({ where: { id } })).isRead, await db.auditLog.count({ where: { tenantId, entityType: 'PortalMessage', entityId: id } })];
    const denied = await read(clerk, ids.money).expect(403);
    expect(denied.body).toMatchObject(CLIENT_FINANCE_SCOPE_DENIED);
    expect(await state(ids.money)).toEqual([false, 0]);
    await read(clerk, 'bulunmayan-ileti').expect(404);
    await read(clerk, ids.plain).expect(201);
    expect(await state(ids.plain)).toEqual([true, 1]);
    await read(permitted, ids.money).expect(201);
    expect(await state(ids.money)).toEqual([true, 1]);
    await read(clerk, ids.money).expect(403); // başkasının okuması metni ona açmaz
  });

  it('yazışma: "kalan" ya da "alacak" yanındaki çıplak sayı da mali sayılır', async () => {
    const hidden = ['Dosyada kalan 77743 göründü, doğru mu?', 'Kalan alacağım 777.43 mü?'];
    const open = ['Dosyada kalan 2 evrak ne zaman hazır olur?', 'Duruşma 12.05 günü saat 14.30 mu?'];
    const mine: string[] = [];
    for (const text of [...hidden, ...open]) mine.push(await message(clientId, 'CLIENT', text));
    const texts = async (who: string) => (await get(who, `/admin/messages/${clientId}`).expect(200)).body.messages.filter((row: any) => mine.includes(row.id)).map((row: any) => row.content);
    expect(await texts(clerk)).toEqual([...hidden.map(() => CLIENT_FINANCE_HIDDEN_NOTICE), ...open]);
    expect(await texts(permitted)).toEqual([...hidden, ...open]);
  });
});
