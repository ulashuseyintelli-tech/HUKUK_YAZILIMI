// ClientService grafiği Linux'ta yükleme sırasında process.exit çağıran pdf-poppler'ı içerebilir.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { ScopeWorld, createScopeWorld, scopeFlag } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { contactTaskDedupeKey } from '../../client/client.service';
import { TASK_VIEW_ALL_KEY, TASK_VIEW_SCOPE_FLAG } from '../task-view-scope';
import { TaskModule } from '../task.module';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Task related visibility requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

// D3 için sentetik ilişki sınıfları. Gerçek 12 satırın dağılımı ya da hata nedeni varsayılmaz.
// fk ve key ayrı müvekkil sıra numaralarıdır. Anahtar nesne erişimi ya da onarım kaynağı olamaz.
const contacts = [
  { seq: 1, fk: 1, key: 1, actor: 'link', visible: true, label: 'CaseLawyer, eski alt tür' },
  { seq: 2, fk: 2, key: 2, actor: 'staff', visible: true, label: 'CaseStaff canView, CLIENT_CONTACT' },
  { seq: 3, fk: 3, key: 3, actor: 'noView', visible: false, label: 'CaseStaff canView kapalı' },
  { seq: 4, fk: 4, key: 4, actor: 'admin', visible: false, label: 'ilişkisiz ADMIN' },
  { seq: 5, fk: 5, key: 5, actor: 'viewer', visible: false, label: 'dosyaya bağlı VIEWER, K16 yok' },
  { seq: 6, fk: 6, key: 6, actor: 'link', visible: false, label: 'yabancı büro müvekkili' },
  { seq: 7, fk: null, key: 7, actor: 'link', visible: false, label: 'yalnız anahtar, görünür müvekkil' },
  { seq: 8, fk: null, key: 8, actor: 'link', visible: false, label: 'yalnız bozuk anahtar' },
  { seq: 9, fk: 9, key: 90, actor: 'link', visible: true, label: 'görünür FK, yabancı anahtar' },
  { seq: 10, fk: 10, key: 100, actor: 'link', visible: false, label: 'gizli FK, görünür anahtar' },
  { seq: 11, fk: 11, key: null, actor: 'link', visible: true, label: 'görünür FK, anahtar yok' },
  { seq: 12, fk: null, key: null, actor: 'link', visible: false, label: 'FK ve anahtar yok' },
] as const;

describeDb('F05 PR-8 — görev ve bağlı nesne görünürlüğü (JWT + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  const tasks = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  const cases = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let jwt: JwtService;
  let w: ScopeWorld;
  const get = (sub: string, path: string) => request(app.getHttpServer()).get(path)
    .set('Authorization', 'Bearer ' + jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' }));
  const taskId = (id: string | number) => 'task-' + w.suffix + '-' + id;
  const clientId = (seq: number) => 'client-' + w.suffix + '-' + seq + '-end';
  const displayName = (seq: number) => 'Sentetik kurum ' + seq + ' ' + w.suffix;
  const debtorId = (scope: string) => 'debtor-' + w.suffix + '-' + scope;
  const foreignAddress = () => 'address-' + w.suffix;
  const contactRows = () => db.task.findMany({
    where: { tenantId: w.tA, id: { in: contacts.map(c => taskId(c.seq)) } },
    select: { id: true, tenantId: true, clientId: true, dedupeKey: true, status: true, updatedAt: true },
    orderBy: { id: 'asc' },
  });
  let before: Awaited<ReturnType<typeof contactRows>>;

  beforeAll(async () => {
    const secret = randomUUID();
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: secret })] }),
        PassportModule.register({ defaultStrategy: 'jwt' }), JwtModule.register({ secret }), TaskModule,
      ],
      providers: [AuthService, JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    app = mod.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
    jwt = mod.get(JwtService);
    w = await createScopeWorld(db, 'f05-related');
    await db.permissionGrant.create({
      data: { tenantId: w.tA, permissionKey: TASK_VIEW_ALL_KEY, subjectUserId: w.u.creator, effect: 'ALLOW', scope: 'GLOBAL' },
    });
    // w.u.link kartı b1'de kayıtlı olsa da başka kiracının dosyası üzerinden K16 oluşamaz.
    for (const seq of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 90, 100]) {
      const foreign = seq === 6 || seq === 90;
      const caseId = foreign ? w.c.b1 : seq === 2 ? w.c.c5 : [3, 10].includes(seq) ? w.c.c6 : w.c.c4;
      await db.client.create({
        data: {
          id: clientId(seq), tenantId: foreign ? w.tB : w.tA, type: 'COMPANY', displayName: displayName(seq),
          companyName: 'Profil alanı ' + seq, caseClients: { create: { caseId } },
        },
      });
    }
    await db.task.createMany({
      data: contacts.map(c => ({
        id: taskId(c.seq), tenantId: w.tA, assigneeId: w.u[c.actor], title: 'Müvekkil iletişim bilgilerini tamamla',
        taskCategory: 'OPERATIONAL_COMPLETENESS' as const, taskSubType: c.seq === 1 ? null : 'CLIENT_CONTACT' as const,
        clientId: c.fk ? clientId(c.fk) : null,
        dedupeKey: c.key ? contactTaskDedupeKey(clientId(c.key)) + (c.seq === 8 ? ':bad' : '') : null,
      })),
    });
    before = await contactRows();
    await db.debtor.createMany({
      data: [
        { tenantId: w.tA, id: debtorId('a'), type: 'INDIVIDUAL', name: 'Sentetik Borçlu', firstName: 'Sentetik', lastName: 'Borçlu' },
        { tenantId: w.tB, id: debtorId('b'), type: 'COMPANY', name: 'Yabancı Borçlu', companyName: 'Yabancı Borçlu' },
      ],
    });
    await db.debtorAddress.create({
      data: { id: foreignAddress(), debtorId: debtorId('b'), city: 'Sentetik', street: 'Yabancı adres' },
    });
    const tenantId = w.tA;
    const assigneeId = w.u.nobody;
    await db.task.createMany({
      data: [
        { id: taskId('bound'), tenantId, assigneeId, caseId: w.c.c4, clientId: clientId(1), title: 'Bağlı görev' },
        { id: taskId('hidden'), tenantId, assigneeId, caseId: w.c.c6, clientId: clientId(3),
          title: 'İletişim ' + displayName(3), description: 'Dosya ' + w.fileNo('c6'),
          reviewNote: 'İç not ' + displayName(3), missingFields: [clientId(3)], dedupeKey: 'HIDDEN:' + clientId(3) },
        { id: taskId('debtor'), tenantId, assigneeId, debtorId: debtorId('a'), title: 'Borçlu bilgilerini tamamla' },
        { id: taskId('foreign'), tenantId, assigneeId, debtorId: debtorId('b'), clientId: clientId(6),
          addressId: foreignAddress(), title: 'Yabancı Borçlu', description: displayName(6), dedupeKey: 'OPCOMP:DEBTOR:' + debtorId('b') },
        { id: taskId('bad-case'), tenantId, assigneeId, caseId: w.c.b1, title: 'Yabancı dosya' },
        { id: taskId('expense'), tenantId, caseId: w.c.c4, title: 'Masraf takibi - ' + displayName(3),
          description: 'Ödeme ' + displayName(3) },
        { id: taskId('other'), tenantId: w.tB, caseId: w.c.b1, assigneeId: w.v.nobody, title: 'Diğer büro' },
      ],
    });
  });

  beforeEach(() => {
    tasks.on();
    cases.on();
  });

  afterAll(async () => {
    tasks.restore();
    cases.restore();
    await app?.close();
    // Sadece bu koşuda oluşturulan test büroları ve sentetik ilişkileri temizlenir.
    await w?.cleanup(async tenants => {
      const tenantId = { in: tenants };
      await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
      await db.task.deleteMany({ where: { tenantId } });
      await db.caseClient.deleteMany({ where: { client: { tenantId } } });
      await db.client.deleteMany({ where: { tenantId } });
      await db.auditLog.deleteMany({ where: { tenantId, action: 'DEBTOR_CREATE' } });
      await db.debtorAddress.deleteMany({ where: { debtor: { tenantId } } });
      await db.debtor.deleteMany({ where: { tenantId } });
    });
    await db.$disconnect();
  });

  const readBoth = async (actor: string, key: string | number) => {
    const id = taskId(key);
    const detail = await get(actor, '/tasks/' + id);
    const list = await get(actor, '/tasks?limit=100');
    expect([detail.status, list.status]).toEqual([200, 200]);
    const row = list.body.data.find((item: { id: string }) => item.id === id);
    expect([detail.body.id, row?.id]).toEqual([id, id]);
    return [detail.body, row];
  };

  // Başarısızlık çıktısında yalnız sızan alan adları yer alsın. Sıra detay, liste.
  const exposed = (row: Record<string, unknown>, markers: string[]) =>
    Object.keys(row).filter(name => markers.some(marker => JSON.stringify(row[name]).includes(marker))).sort();

  it.each(contacts)('D3 $seq — $label', async ({ seq, fk, key, actor, visible }) => {
    const rows = await readBoth(w.u[actor], seq);
    const client = visible && fk ? { id: clientId(fk), displayName: displayName(fk) } : null;
    const hidden = [
      ...(!visible && fk ? [clientId(fk), displayName(fk)] : []),
      ...(key && (!visible || key !== fk) ? [clientId(key), displayName(key)] : []),
    ];
    expect(rows.map(row => exposed(row, hidden))).toEqual([[], []]);
    expect(rows.map(row => row.client)).toEqual([client, client]);
    for (const row of rows) expect(row).not.toHaveProperty('dedupeKey');
    if (!visible) expect(rows.map(row => row.clientId ?? null)).toEqual([null, null]);
  });

  it('D3 — 12 ayrı sentetik satırın ilişkisi, durumu ve değişim anı okuma ile değişmez', async () => {
    expect(before).toHaveLength(12);
    expect(before.filter(row => row.clientId === null)).toHaveLength(3);
    expect(before.filter(row => row.dedupeKey === null)).toHaveLength(2);
    expect(await contactRows()).toEqual(before);
  });

  it('atanan kişi görevini görür, saklı dosya ve müvekkil kimliği serbest metin dahil dönmez', async () => {
    const rows = await readBoth(w.u.nobody, 'hidden');
    const hidden = [w.c.c6, w.fileNo('c6'), clientId(3), displayName(3)];
    expect(rows.map(row => exposed(row, hidden))).toEqual([[], []]);
    for (const row of rows) {
      expect(row.case).toBeNull();
      expect(row.client).toBeNull();
    }
  });

  it('görev büro izni, liste bayrağı kapalıyken de K16 ya da dosya kapsamını açmaz', async () => {
    tasks.off();
    for (const row of await readBoth(w.u.creator, 'bound')) {
      expect(row.case).toBeNull();
      expect(row.caseId ?? null).toBeNull();
      expect(row.client).toBeNull();
      expect(row.clientId ?? null).toBeNull();
    }
  });

  it('CaseLawyer bağlı görevi, dosya numarasını ve yetkili müvekkil özetini birlikte görebilir', async () => {
    for (const row of await readBoth(w.u.link, 'bound')) {
      expect(row.case).toMatchObject({ id: w.c.c4, fileNumber: w.fileNo('c4') });
      expect(row.client).toEqual({ id: clientId(1), displayName: displayName(1) });
    }
  });

  it('dosya izni tek başına müvekkil kartını açmaz', async () => {
    tasks.off();
    for (const row of await readBoth(w.u.allow, 'bound')) {
      expect(row.case).toMatchObject({ id: w.c.c4, fileNumber: w.fileNo('c4') });
      expect(row.client).toBeNull();
      expect(row.clientId ?? null).toBeNull();
    }
  });

  // R06b S25: dosyasız borçlunun kartını yalnız kaydı açan ve yetkili yönetici görür.
  it('dosyasız borçlunun kartı kaydı açana görünür (yalnız ad ve kimlik); kaydı başkası açtıysa boş kalır', async () => {
    for (const row of await readBoth(w.u.nobody, 'debtor')) expect(row.debtor).toBeNull();
    await db.auditLog.create({ data: { tenantId: w.tA, userId: w.u.nobody, action: 'DEBTOR_CREATE', entityType: 'DEBTOR', entityId: debtorId('a') } });
    for (const row of await readBoth(w.u.nobody, 'debtor')) {
      expect(row.debtor).toEqual({ id: debtorId('a'), name: 'Sentetik Borçlu' });
      expect(row.case).toBeNull();
    }
  });

  it.each([true, false])('başka büronun doğrudan ilişkileri ve anahtarı saklanır (kapsam bayrakları %s)', async enabled => {
    if (!enabled) {
      tasks.off();
      cases.off();
    }
    const rows = await readBoth(w.u.nobody, 'foreign');
    const hidden = [w.tB, foreignAddress(), debtorId('b'), 'Yabancı Borçlu', clientId(6), displayName(6)];
    expect(rows.map(row => exposed(row, hidden))).toEqual([[], []]);
    for (const row of rows) {
      expect(row.client).toBeNull();
      expect(row.debtor).toBeNull();
    }
  });

  it('gizli dosya filtresi sayaçlarıyla bile bir görev bağını doğrulamaz', async () => {
    const hidden = await get(w.u.nobody, '/tasks?caseId=' + w.c.c6);
    const missing = await get(w.u.nobody, '/tasks?caseId=' + w.missing);
    expect(hidden.status).toBe(200);
    expect(hidden.body).toEqual(missing.body);
    expect(hidden.body.data).toEqual([]);
    expect(hidden.body.meta.total).toBe(0);
  });

  it('görünen dosya, masraf üreticisinin metnindeki diğer müvekkili açmaz', async () => {
    for (const row of await readBoth(w.u.link, 'expense')) {
      expect(row.case?.id).toBe(w.c.c4);
      expect(row.scopeRestricted).toBe(true);
      expect(row.description).toBeNull();
      expect(JSON.stringify(row)).not.toContain(displayName(3));
    }
  });

  const putPriority = (sub: string, path: string) => request(app.getHttpServer()).put(path)
    .set('Authorization', 'Bearer ' + jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' }))
    .send({ priority: 'HIGH' });

  it('yazım yanıtında ve geçmişte de gizli bağ ve açıklama açılmaz', async () => {
    // Dosyayı gören avukat yazar; metindeki diğer müvekkil ona yine açılmaz.
    const path = '/tasks/' + taskId('expense');
    const hidden = [clientId(3), displayName(3)];
    const res = await putPriority(w.u.link, path);
    expect(res.status).toBe(200);
    expect(exposed(res.body, hidden)).toEqual([]);
    expect(res.body).toMatchObject({ priority: 'HIGH', scopeRestricted: true, description: null });
    const saved = await db.task.findUniqueOrThrow({ where: { id: taskId('expense') } });
    expect([saved.priority, saved.description]).toEqual(['HIGH', 'Ödeme ' + displayName(3)]);
    const history = await get(w.u.link, path + '/history');
    expect(history.status).toBe(200);
    expect(history.body.data).toHaveLength(1);
    expect(exposed(history.body, hidden)).toEqual([]);
  });

  it('K-EK-09: atanan, görmediği dosyanın görevini yazamaz; ret ve geçmiş gizli bağı açmaz', async () => {
    const actor = w.u.nobody;
    const path = '/tasks/' + taskId('hidden');
    const hidden = [w.c.c6, w.fileNo('c6'), clientId(3), displayName(3)];
    const saved = await db.task.findUniqueOrThrow({ where: { id: taskId('hidden') } });
    const res = await putPriority(actor, path);
    expect([res.status, res.body]).toEqual([404, (await putPriority(actor, '/tasks/' + w.missing)).body]);
    expect(exposed(res.body, hidden)).toEqual([]);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId('hidden') } })).toEqual(saved);
    const history = await get(actor, path + '/history');
    expect(history.status).toBe(200);
    expect(exposed(history.body, hidden)).toEqual([]);
  });

  it('JWT yoksa 401, görev görünmüyorsa yabancı, hatalı ve olmayan nesne aynı 404', async () => {
    expect((await request(app.getHttpServer()).get('/tasks')).status).toBe(401);
    const actor = w.u.staff;
    const missing = await get(actor, '/tasks/' + w.missing);
    expect(missing.status).toBe(404);
    for (const key of ['bound', 'other', 'bad-case']) {
      const result = await get(actor, '/tasks/' + taskId(key));
      expect(result.status).toBe(404);
      expect(result.body).toEqual(missing.body);
    }
    expect((await get(w.u.nobody, '/tasks/' + taskId('bad-case'))).status).toBe(404);
    const list = await get(w.u.nobody, '/tasks');
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(4);
    expect(list.body.data.map((row: { id: string }) => row.id).sort())
      .toEqual(['bound', 'hidden', 'debtor', 'foreign'].map(taskId).sort());
  });
});
