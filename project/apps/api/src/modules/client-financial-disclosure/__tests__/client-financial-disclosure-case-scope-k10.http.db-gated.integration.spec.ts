jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No renderer in F09 K10 case-scope acceptance'); } }));
import { Test } from '@nestjs/testing';
import { ConfigModule, type ConfigService } from '@nestjs/config';
import { ForbiddenException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request = require('supertest');
import { PrismaClient } from '@prisma/client';
import { describeDb } from '../../../../test/describe-db';
import { stopScopeAppScheduledJobs } from '../../../../test/p3-scope-world';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { ClientFinancialDisclosureCommandService } from '../../client-settlement/client-financial-disclosure-command.service';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { EmailProviderService } from '../../notification/email-provider.service';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { ClientFinancialDisclosurePublicationService } from '../client-financial-disclosure-publication.service';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure.module';
import { revokeClientFinance, appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 K10 — mali bildirimin yazım uçları (onay, yayın, geri alma, iptal, hazırlama) DOSYA GÖRÜNÜM KAPSAMINA bağlıdır.
 * GERÇEK HTTP + üretimdeki iki modül (`ClientSettlementModule` hazırlama, `ClientFinancialDisclosureModule` onay / yayın) +
 * GERÇEK PostgreSQL 16; dosya kapsamı bayrağı AÇIKTIR (aksi yazılmadıkça).
 *
 * Kabul ölçütü:
 *  1. Kapsam içi onaycı işlem yapar.
 *  2. Kapsam dışı kişi varlık sızdırmayan ret alır: var olmayan sürümle AYNI 404 gövdesi; kayıt, denetim izi ve
 *     gönderim değişmez.
 *  3. Bağımsız onaycı sayımı kapsamı hesaba katar; eşik (2) altında sonuç ve nedeni açıkça döner.
 *  4. Mevcut hiçbir denetim kaldırılmaz (yeterlilik, öz-onay yasağı, dört göz, VIEWER, kiracı); bayrak kapalıyken
 *     davranış ve sayım bugünkü gibidir.
 *
 * Sahte olan TEK şey sağlayıcının ağ çağrısı ile kimlik bağdaştırıcısıdır. Bütün veriler sentetiktir.
 */
describeDb('F09 K10 — mali bildirim yazımları dosya görünüm kapsamında (HTTP + gerçek PG)', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `k10-t-${S}`;
  const tB = `k10-tb-${S}`;
  const clA = `k10-cl-${S}`;
  /** Dosyalar: `ana` üç onaycılı, `tek` tek onaycılı, `yok` onaycısız (yalnız talep eden görür). */
  type Dosya = 'ana' | 'tek' | 'yok';
  const caseId = (dosya: Dosya) => `k10-case-${dosya}-${S}`;
  const caseClientId = (dosya: Dosya) => `k10-cc-${dosya}-${S}`;

  // Dosyada görevli olanlar
  const hz = `k10-hz-${S}`; // LAWYER: hazırlayan ve onay isteyen; onaycı değil
  const mn = `k10-mn-${S}`; // MANAGER: ofis onaycısı
  const p1 = `k10-p1-${S}`; // PARTNER: içerik onaycısı
  const p2 = `k10-p2-${S}`; // PARTNER: yayımlayan / iptal eden / geri alan
  const yt = `k10-yt-${S}`; // LAWYER: dosyada görevli ama onay yetkisi yok
  const vw = `k10-vw-${S}`; // VIEWER rolü + PARTNER avukat
  // Dosyada görevli OLMAYANLAR (aynı büro)
  const dp = `k10-dp-${S}`; // PARTNER: onay yetkisi var, dosyayı göremez
  const dm = `k10-dm-${S}`; // MANAGER: onay yetkisi var, dosyayı göremez
  const dl = `k10-dl-${S}`; // LAWYER: onay yetkisi de yok, dosyayı da göremez
  // Başka büro
  const yb = `k10-yb-${S}`; // PARTNER

  /** Sentetik, sağlama basamağı geçerli kimlik numarası (gerçek kişiye ait değildir; rastgele üretilir). */
  const syntheticIdentity = (): string => {
    const d = [1 + Math.floor(Math.random() * 9), ...Array.from({ length: 8 }, () => Math.floor(Math.random() * 10))];
    const d10 = ((((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10) + 10) % 10;
    const d11 = ([...d, d10].reduce((a, b) => a + b, 0)) % 10;
    return [...d, d10, d11].join('');
  };

  let app: INestApplication;
  let client: PrismaClient;
  let command: ClientFinancialDisclosureCommandService;
  const providerCalls: string[] = [];
  /** Bu adreslere gönderim sağlayıcı tarafından kesin reddedilir (SEND_FAILED aşaması için). */
  const rejected = new Set<string>();
  /** Sağlayıcı çağrısı sürerken çalıştırılacak iş (yarış testi). */
  let duringSend: (() => Promise<unknown>) | null = null;
  const flags = [CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG, CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG, CASE_VIEW_SCOPE_FLAG];
  const originalFlags = new Map(flags.map((flag) => [flag, process.env[flag]]));

  const colId = (key: string) => `k10-col-${key}-${S}`;
  const dispId = (key: string) => `k10-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string, dosya: Dosya = 'ana') => {
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseId(dosya)}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'k10-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseId(dosya)}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${caseClientId(dosya)}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('k10-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('k10-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
  };

  const post = (id: string, name: string, actor: string, body: object = {}) =>
    request(app.getHttpServer()).post(`/client-financial-disclosures/${id}/${name}`).set('x-test-user', actor).send(body);
  const officePost = (path: string, actor: string, body: object = {}) =>
    request(app.getHttpServer()).post(`/client-financial-disclosures/office/clients/${clA}/${path}`).set('x-test-user', actor).send(body);

  type Stage = 'DRAFT' | 'OFFICE_APPROVAL_PENDING' | 'OFFICE_APPROVED' | 'CONTENT_APPROVAL_PENDING' | 'CONTENT_APPROVED' | 'PUBLISHED';
  const STAGES: readonly Stage[] = ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'PUBLISHED'];

  /** Var olan sürümü istenen aşamaya, dosyada GÖREVLİ kişilerin HTTP komutlarıyla taşır. */
  const advanceExisting = async (id: string, key: string, stage: Stage) => {
    const reached = (target: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(target);
    if (reached('OFFICE_APPROVAL_PENDING')) await post(id, 'request-office-approval', hz).expect(201);
    if (reached('OFFICE_APPROVED')) await post(id, 'complete-office-approval', mn).expect(201);
    if (reached('CONTENT_APPROVAL_PENDING')) {
      await post(id, 'request-content-approval', hz, { approvedRecipientEmail: recipient(key) }).expect(201);
    }
    if (reached('CONTENT_APPROVED')) await post(id, 'complete-content-approval', p1).expect(201);
    if (reached('PUBLISHED')) await post(id, 'publish', p2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
  };
  const advance = async (key: string, stage: Stage, dosya: Dosya = 'ana'): Promise<string> => {
    await seedSource(key, dosya);
    const created = await command.createFromDisposition(tA, dispId(key), { userId: hz });
    await advanceExisting(created.disclosureVersionId, key, stage);
    return created.disclosureVersionId;
  };

  const versionRow = (id: string) => prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } });
  /** Ret atomikliği kanıtı: kökün bütün sürümleri, onay talepleri ve denetim izi. */
  const persisted = async (id: string) => {
    const { disclosureId } = await versionRow(id);
    const versions = await prisma.clientFinancialDisclosureVersion.findMany({ where: { tenantId: tA, disclosureId }, orderBy: { version: 'asc' } });
    const ids = versions.map((v) => v.id);
    return {
      root: await prisma.clientFinancialDisclosure.findUniqueOrThrow({ where: { id: disclosureId } }),
      versions,
      requests: await prisma.officeApprovalRequest.findMany({ where: { tenantId: tA, targetRef: { in: ids } }, orderBy: { id: 'asc' } }),
      audits: await prisma.auditLog.findMany({ where: { tenantId: tA, entityId: { in: ids } }, orderBy: { id: 'asc' } }),
    };
  };
  const answer = (r: request.Response) => ({ status: r.status, body: r.body });
  const assign = (userId: string, dosya: Dosya) =>
    prisma.caseLawyer.create({ data: { id: `k10-al-${dosya}-${userId}`, caseId: caseId(dosya), lawyerId: `lw-${userId}` } });
  const unassign = (userId: string, dosya: Dosya) => prisma.caseLawyer.delete({ where: { id: `k10-al-${dosya}-${userId}` } });
  const viewAll = (userId: string) =>
    prisma.permissionGrant.create({ data: { tenantId: tA, subjectUserId: userId, permissionKey: CASE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } });

  /** Owner kararı 27.12.2026, soru 51-B: mali onayı yalnız mali yetki sahibi ile ikinci mali yetkili verir; vaka, onaylayacak iki kişiyi adıyla belirler. */
  const appointApprovers = async (manager: string, second: string) => {
    await appointFinanceManager(prisma, tA, manager);
    await appointSecondFinanceApprover(prisma, tA, second);
  };

  beforeAll(async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','K10-${S}','${tA}',now(),now()), ('${tB}','K10B-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","email","updatedAt") VALUES ('${clA}','${tA}','PERSON'::"ClientType",'muvekkil-${S}@example.test',now())`);
    for (const dosya of ['ana', 'tek', 'yok'] as const) {
      await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseId(dosya)}','${tA}','K10-${dosya}-${S}','GENERAL_EXECUTION'::"CaseType",now())`);
      await sql(`INSERT INTO "CaseClient"("id","caseId","clientId","updatedAt") VALUES ('${caseClientId(dosya)}','${caseId(dosya)}','${clA}',now())`);
    }
    const people: Array<[id: string, tenant: string, rank: string, role?: string]> = [
      [hz, tA, 'LAWYER'], [mn, tA, 'MANAGER'], [p1, tA, 'PARTNER'], [p2, tA, 'PARTNER'], [yt, tA, 'LAWYER'],
      [vw, tA, 'PARTNER', 'VIEWER'], [dp, tA, 'PARTNER'], [dm, tA, 'MANAGER'], [dl, tA, 'LAWYER'], [yb, tB, 'PARTNER'],
    ];
    const identities = new Set<string>();
    while (identities.size < people.length) identities.add(syntheticIdentity());
    const identity = [...identities];
    for (const [index, [id, tenant, rank, role]] of people.entries()) {
      await sql(`INSERT INTO "User"("id","tenantId","email","name","surname","role","isActive","updatedAt")
        VALUES ('${id}','${tenant}','${id}@example.test','U','${id}','${role ?? 'USER'}'::"UserRole",true,now())`);
      await sql(`INSERT INTO "Lawyer"("id","tenantId","userId","name","surname","lawyerRank","canApproveOfficeActions","tckn","updatedAt")
        VALUES ('lw-${id}','${tenant}','${id}','L','${rank}','${rank}'::"LawyerRank",false,'${identity[index]}',now())`);
    }
    for (const id of [hz, mn, p1, p2, yt, vw]) await assign(id, 'ana');
    for (const id of [hz, mn]) await assign(id, 'tek');
    await assign(hz, 'yok');
    // Konu dosya kapsamıdır: dosyayı göremeyenler dahil büronun herkesi müvekkil iznini taşır (owner kararı 27.12.2026, soru 17-B).
    for (const id of [hz, mn, p1, p2, yt, vw, dp, dm, dl]) await grantClientFinance(prisma, tA, id, clA);

    client = new PrismaClient();
    const email = new EmailProviderService({ get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined) } as unknown as ConfigService);
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      providerCalls.push(o.to);
      await duringSend?.();
      return (rejected.has(o.to)
        ? { success: false, errorCode: 'SMTP_550', provider: 'smtp', deliveryOutcome: 'REJECTED' }
        : { success: true, messageId: `smtp-k10-${providerCalls.length}-${S}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' }) as never;
    });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule,
        ClientSettlementModule, ClientFinancialDisclosureModule,
      ],
    })
      .overrideProvider(PrismaService).useValue(client)
      .overrideProvider(EmailProviderService).useValue(email)
      .overrideGuard(JwtAuthGuard).useValue({
        canActivate: async (context: { switchToHttp: () => { getRequest: () => any } }) => {
          const req = context.switchToHttp().getRequest();
          const id = req.headers['x-test-user'];
          const user = typeof id === 'string' ? await prisma.user.findUnique({ where: { id } }) : null;
          if (!user?.isActive) throw new ForbiddenException();
          req.user = user;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    stopScopeAppScheduledJobs(app);
    command = module.get(ClientFinancialDisclosureCommandService, { strict: false });
  });

  afterAll(async () => {
    await app?.close();
    await client?.$disconnect();
    for (const [flag, value] of originalFlags) {
      if (value === undefined) delete process.env[flag];
      else process.env[flag] = value;
    }
    await sql(`DELETE FROM "AuditLog" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "OfficeApprovalRequest" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "PermissionGrant" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureLine" WHERE "tenantId" = '${tA}'`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = NULL WHERE "tenantId" = '${tA}'`);
    await sql(`UPDATE "ClientFinancialDisclosureVersion" SET "supersedesVersionId" = NULL WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'k10-dl-%${S}%'`);
    await sql(`DELETE FROM "CollectionDisposition" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Collection" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientContact" WHERE "clientId" = '${clA}'`);
    await sql(`DELETE FROM "CaseLawyer" WHERE "caseId" LIKE 'k10-case-%${S}'`);
    await sql(`DELETE FROM "Lawyer" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "User" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "CaseClient" WHERE "caseId" LIKE 'k10-case-%${S}'`);
    await sql(`DELETE FROM "Case" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Client" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Tenant" WHERE id IN ('${tA}','${tB}')`);
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
    await appointApprovers(mn, p1); // ofis onayını mn, içerik onayını p1 verir
  });

  // ── Ölçüt 1 + 2: on yazım ucu ─────────────────────────────────────────────────────────────────────────────
  type Command = {
    readonly name: string;
    readonly stage: Stage;
    /** Aşamaya getirildikten sonraki ek hazırlık (aktör: komutu deneyecek kişi). */
    readonly prepare?: (id: string, key: string, actor: string) => Promise<void>;
    readonly body?: (key: string) => object;
    readonly allowed: string;
    readonly result: string;
  };
  /** İçerik onaylı sürümün ilk gönderimi kesin reddedilir (SEND_FAILED); aşama zaten ilerlemişse dokunmaz. */
  const rejectFirstSend: Command['prepare'] = async (id, key) => {
    if ((await versionRow(id)).status !== 'CONTENT_APPROVED') return;
    rejected.add(recipient(key));
    await post(id, 'publish', p2).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
    rejected.delete(recipient(key));
  };
  const COMMANDS: readonly Command[] = [
    { name: 'request-office-approval', stage: 'DRAFT', allowed: hz, result: 'OFFICE_APPROVAL_PENDING' },
    { name: 'complete-office-approval', stage: 'OFFICE_APPROVAL_PENDING', allowed: mn, result: 'OFFICE_APPROVED' },
    {
      // Genel yüzeyden tüketilmiş onay kararının bildirime uygulanması: karar, komutu deneyen kişiye aittir.
      name: 'reconcile-consumed-office-approval', stage: 'OFFICE_APPROVAL_PENDING', allowed: mn, result: 'OFFICE_APPROVED',
      prepare: async (id, _key, actor) => {
        await prisma.officeApprovalRequest.updateMany({
          where: { tenantId: tA, targetRef: id }, data: { status: 'APPROVED', approverUserId: actor, decidedAt: new Date('2026-03-03T09:00:00Z') },
        });
      },
    },
    {
      name: 'request-content-approval', stage: 'OFFICE_APPROVED', allowed: hz, result: 'CONTENT_APPROVAL_PENDING',
      body: (key) => ({ approvedRecipientEmail: recipient(key) }),
    },
    { name: 'complete-content-approval', stage: 'CONTENT_APPROVAL_PENDING', allowed: p1, result: 'CONTENT_APPROVED' },
    { name: 'publish', stage: 'CONTENT_APPROVED', allowed: p2, result: 'PUBLISHED' },
    { name: 'retry-publication', stage: 'CONTENT_APPROVED', allowed: p2, result: 'PUBLISHED', prepare: rejectFirstSend },
    {
      name: 'cancel', stage: 'CONTENT_APPROVED', allowed: p2, result: 'CANCELLED',
      body: () => ({ reason: 'Sentetik iptal gerekçesi', expectedStatus: 'CONTENT_APPROVED' }),
    },
    {
      name: 'close-send', stage: 'CONTENT_APPROVED', allowed: p2, result: 'CANCELLED', prepare: rejectFirstSend,
      body: () => ({ reason: 'Sentetik kapatma gerekçesi', expectedStatus: 'SEND_FAILED' }),
    },
    {
      name: 'reverse', stage: 'PUBLISHED', allowed: p2, result: 'REVERSED',
      body: () => ({ correctionReason: 'Sentetik geri alma gerekçesi' }),
    },
  ];

  it.each(COMMANDS)('$name: dosyayı göremeyen kişi var olmayan bildirimle AYNI 404ü alır ve hiçbir kayıt değişmez; dosyada görevli kişi işlemi yapar', async (c) => {
    const key = `u-${COMMANDS.indexOf(c)}`;
    const id = await advance(key, c.stage);
    for (const actor of [dp, dm, dl, yb]) {
      await c.prepare?.(id, key, actor);
      const before = await persisted(id);
      const sent = providerCalls.length;
      const missing = answer(await post(`yok-${S}`, c.name, actor, c.body?.(key)));
      const denied = answer(await post(id, c.name, actor, c.body?.(key)));
      expect(denied).toEqual(missing);
      expect(denied.status).toBe(404);
      expect(JSON.stringify(denied.body)).not.toContain(id);
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(sent);
    }
    await c.prepare?.(id, key, c.allowed);
    await post(id, c.name, c.allowed, c.body?.(key)).expect(201).expect((r) => expect(r.body.status).toBe(c.result));
    expect((await versionRow(id)).status).toBe(c.result);
  });

  it('supersede: eski ya da yeni sürümün dosyasını göremeyen kişi AYNI 404ü alır; dosyada görevli kişinin yinelemesi aynı sonucu döner', async () => {
    const old = await advance('ss-eski', 'PUBLISHED');
    const draft = (await officePost(`versions/${old}/corrections`, hz, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
    await advanceExisting(draft, 'ss-eski', 'PUBLISHED');
    const elsewhere = await advance('ss-baska', 'DRAFT', 'tek');
    const body = { supersedingVersionId: draft, correctionReason: 'Sentetik düzeltme gerekçesi' };
    const before = await persisted(old);
    for (const actor of [dp, yb]) {
      const missing = answer(await post(`yok-${S}`, 'supersede', actor, body));
      const denied = answer(await post(old, 'supersede', actor, body));
      expect(denied).toEqual(missing);
      expect(denied.status).toBe(404);
    }
    // p2 `tek` dosyasında görevli değildir: o dosyanın sürümünü "yeni sürüm" diye vermek var olmayan sürümle aynıdır.
    const missingFresh = answer(await post(old, 'supersede', p2, { ...body, supersedingVersionId: `yok-${S}` }));
    expect(answer(await post(old, 'supersede', p2, { ...body, supersedingVersionId: elsewhere }))).toEqual(missingFresh);
    expect(missingFresh.status).toBe(404);
    expect(await persisted(old)).toEqual(before);
    await post(old, 'supersede', p2, body).expect(201).expect((r) => expect(r.body).toMatchObject({ status: 'SUPERSEDED', replayed: true }));
    expect(await persisted(old)).toEqual(before);
  });

  it('görevi kaldırılan onaycı yinelemeyle bile sonuç öğrenemez; görevi geri verilince yineleme aynı sonucu döner', async () => {
    const id = await advance('gorev', 'OFFICE_APPROVED');
    await post(id, 'complete-office-approval', mn).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
    const before = await persisted(id);
    await unassign(mn, 'ana');
    try {
      const missing = answer(await post(`yok-${S}`, 'complete-office-approval', mn));
      expect(answer(await post(id, 'complete-office-approval', mn))).toEqual(missing);
      expect(missing.status).toBe(404);
      expect(await persisted(id)).toEqual(before);
    } finally {
      await assign(mn, 'ana');
    }
    await post(id, 'complete-office-approval', mn).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
  });

  it('gönderimden hemen önce de kapsam aranır: gönderim hazırlandıktan sonra dosyadan çıkarılan kişi e-postayı çıkaramaz', async () => {
    const id = await advance('sahiplenme', 'CONTENT_APPROVED');
    const publication = app.get(ClientFinancialDisclosurePublicationService, { strict: false });
    const caseFilter = await app.get(CaseViewScopeService, { strict: false }).caseRowFilter(tA, p2);
    const input = { tenantId: tA, disclosureVersionId: id, actorUserId: p2, caseFilter };
    await publication.beginSend(input);
    const sent = providerCalls.length;
    await unassign(p2, 'ana');
    try {
      await expect(publication.dispatchAndPublish(input)).rejects.toMatchObject({ status: 404 });
    } finally {
      await assign(p2, 'ana');
    }
    expect(providerCalls).toHaveLength(sent);
    expect((await versionRow(id)).status).toBe('SEND_PENDING');
    await post(id, 'publish', p2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    expect(providerCalls).toHaveLength(sent + 1);
  });

  it('gönderim sürerken dosyadan çıkarılan kişinin kabul edilmiş gönderimi yarım kalmaz: sonuç yazılır, sonraki işlemi 404 alır', async () => {
    const id = await advance('yaris', 'CONTENT_APPROVED');
    duringSend = () => unassign(p2, 'ana');
    try {
      await post(id, 'publish', p2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(await versionRow(id)).toMatchObject({ status: 'PUBLISHED', providerMessageId: expect.any(String) });
      await post(id, 'reverse', p2, { correctionReason: 'Sentetik geri alma gerekçesi' }).expect(404);
    } finally {
      duringSend = null;
      await assign(p2, 'ana');
    }
    expect((await versionRow(id)).status).toBe('PUBLISHED');
  });

  it('büro geneli dosya görünümü verilmiş onaycı dosyada görevli olmadan işlem yapar; izin kalkınca 404 alır', async () => {
    await appointApprovers(mn, dp);
    const id = await advance('genel', 'OFFICE_APPROVAL_PENDING');
    await post(id, 'complete-office-approval', dp).expect(404);
    const grant = await viewAll(dp);
    try {
      await post(id, 'complete-office-approval', dp).expect(201).expect((r) => expect(r.body.status).toBe('OFFICE_APPROVED'));
      expect((await versionRow(id)).officeApprovedById).toBe(dp);
    } finally {
      await prisma.permissionGrant.delete({ where: { id: grant.id } });
    }
    await post(id, 'cancel', dp, { reason: 'Sentetik gerekçe', expectedStatus: 'OFFICE_APPROVED' }).expect(404);
    expect((await versionRow(id)).status).toBe('OFFICE_APPROVED');
  });

  // ── Ölçüt 4: mevcut denetimler ────────────────────────────────────────────────────────────────────────────
  it('dosyayı görmek onay yetkisi vermez: yetersiz avukat, talep eden, ikinci onayı vermek isteyen aynı kişi ve VIEWER eskisi gibi 403 alır', async () => {
    const id = await advance('denetim', 'OFFICE_APPROVAL_PENDING');
    const code = (expected: string) => (r: request.Response) => expect(r.body.code).toBe(expected);
    let before = await persisted(id);
    await post(id, 'complete-office-approval', yt).expect(403).expect(code('DISCLOSURE_APPROVAL_NOT_ELIGIBLE'));
    await post(id, 'complete-office-approval', hz).expect(403).expect(code('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
    await post(id, 'complete-office-approval', vw).expect(403).expect(code('VIEWER_WRITE_DENIED'));
    await post(id, 'cancel', yt, { reason: 'Sentetik gerekçe', expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(403)
      .expect(code('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
    expect(await persisted(id)).toEqual(before);

    await post(id, 'complete-office-approval', mn).expect(201);
    await post(id, 'request-content-approval', hz, { approvedRecipientEmail: recipient('denetim') }).expect(201);
    before = await persisted(id);
    await post(id, 'complete-content-approval', mn).expect(403).expect(code('DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION'));
    await post(id, 'complete-content-approval', hz).expect(403).expect(code('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
    expect(await persisted(id)).toEqual(before);

    await post(id, 'complete-content-approval', p1).expect(201);
    before = await persisted(id);
    const sent = providerCalls.length;
    await post(id, 'publish', yt).expect(403).expect(code('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
    await post(id, 'publish', vw).expect(403).expect(code('VIEWER_WRITE_DENIED'));
    expect(await persisted(id)).toEqual(before);
    expect(providerCalls).toHaveLength(sent);
  });

  /** Onay kutusunun aynı bildirim için gösterdiği sayı (talep eden: Taleplerim; onaycı: gelen kutusu). */
  const approvalBoxCount = async (versionId: string, actor: string) => {
    const res = await request(app.getHttpServer()).get(`/office-approvals/${actor === hz ? 'mine' : 'inbox'}`).set('x-test-user', actor).expect(200);
    return (res.body.data as Array<{ targetRef: string; independentApproverCount: number | null }>).find((row) => row.targetRef === versionId)?.independentApproverCount;
  };

  // ── Ölçüt 3: bağımsız onaycı sayımı ───────────────────────────────────────────────────────────────────────
  it('sayım yalnız dosyayı görebilen mali yetkilileri sayar ve göremeyenleri ayrı bildirir (ofis onayı ve içerik onayı talebi)', async () => {
    await seedSource('sayim');
    const id = (await command.createFromDisposition(tA, dispId('sayim'), { userId: hz })).disclosureVersionId;
    // Soru 51-B: mn sahip, p1 ikinci mali yetkili. p2, dp ve dm rütbece yeterlidir ama mali onay veremez: ne sayıma ne nedene girer.
    const counts = { independentApproverCount: 2 };
    await post(id, 'request-office-approval', hz).expect(201).expect((r) => {
      expect(r.body).toMatchObject({ replayed: false, ...counts });
      expect(r.body).not.toHaveProperty('approversWithoutCaseAccess');
    });
    await post(id, 'request-office-approval', hz).expect(201).expect((r) => expect(r.body).toMatchObject({ replayed: true, ...counts }));
    expect(await approvalBoxCount(id, hz)).toBe(counts.independentApproverCount); // Y-8: onay kutusu = bildirim ekranı
    expect(await approvalBoxCount(id, p1)).toBe(counts.independentApproverCount);
    expect(await approvalBoxCount(id, dp)).toBeUndefined(); // dosyayı görmeyen ortağın kutusunda talep yoktur
    await post(id, 'complete-office-approval', mn).expect(201);
    await post(id, 'request-content-approval', hz, { approvedRecipientEmail: recipient('sayim') }).expect(201)
      .expect((r) => expect(r.body).toMatchObject({ status: 'CONTENT_APPROVAL_PENDING', ...counts }));

    const again = (expected: object) => post(id, 'request-content-approval', hz, { approvedRecipientEmail: recipient('sayim') }).expect(201)
      .expect((r) => expect(r.body).toMatchObject({ replayed: true, ...expected }));
    // İkinci mali yetkili dosyayı görmüyorsa sayılmaz, nedeni ayrıca bildirilir; müvekkil mali izni olmayan da sayılmaz (soru 17-B).
    await appointApprovers(mn, dp);
    await again({ independentApproverCount: 1, approversWithoutCaseAccess: 1 });
    await revokeClientFinance(prisma, tA, mn, clA);
    try { await again({ independentApproverCount: 0, approversWithoutCaseAccess: 1 }); } finally { await grantClientFinance(prisma, tA, mn, clA); }
    // İkinci mali yetkili belirlenmemişse kimse onaylayamaz.
    await appointSecondFinanceApprover(prisma, tA, null);
    await again({ independentApproverCount: 0, blockedReason: 'NO_SECOND_FINANCE_APPROVER' });
    // Dosyayı görenlerin mali izni eksikse neden budur.
    await appointApprovers(mn, p1);
    for (const who of [mn, p1]) await revokeClientFinance(prisma, tA, who, clA);
    try { await again({ independentApproverCount: 0, blockedReason: 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS' }); }
    finally { for (const who of [mn, p1]) await grantClientFinance(prisma, tA, who, clA); }
    await appointApprovers(mn, dp);

    // Büro geneli görünüm verilen mali yetkili görev almadan da sayılır.
    const grant = await viewAll(dp);
    try {
      await post(id, 'request-content-approval', hz, { approvedRecipientEmail: recipient('sayim') }).expect(201)
        .expect((r) => {
          expect(r.body).toMatchObject({ replayed: true, independentApproverCount: 2 });
          expect(r.body).not.toHaveProperty('approversWithoutCaseAccess');
        });
    } finally {
      await prisma.permissionGrant.delete({ where: { id: grant.id } });
    }
  });

  it.each([
    { dosya: 'tek' as const, independentApproverCount: 1, approversWithoutCaseAccess: 1 },
    { dosya: 'yok' as const, independentApproverCount: 0, approversWithoutCaseAccess: 2 },
  ])('eşik altı ($independentApproverCount onaycı): sonuç ve nedeni açıkça döner, talep yine oluşur', async ({ dosya, ...counts }) => {
    const key = `esik-${dosya}`;
    await seedSource(key, dosya);
    const id = (await command.createFromDisposition(tA, dispId(key), { userId: hz })).disclosureVersionId;
    await post(id, 'request-office-approval', hz).expect(201)
      .expect((r) => expect(r.body).toMatchObject({ status: 'OFFICE_APPROVAL_PENDING', ...counts }));
    expect((await versionRow(id)).status).toBe('OFFICE_APPROVAL_PENDING');
    expect(await approvalBoxCount(id, hz)).toBe(counts.independentApproverCount);
  });

  // ── Hazırlama (ilk taslak), düzeltme ve yeni bildirim ─────────────────────────────────────────────────────
  it('hazırlama: dosyayı göremeyen avukat uydurma başvuruyla aynı 404ü alır, bildirim oluşmaz; dosyada görevli avukat hazırlar', async () => {
    await seedSource('hazirla');
    const sources = await request(app.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/preparation-sources`).set('x-test-user', hz).expect(200);
    const open = sources.body.items.filter((i: { existingDisclosure: unknown }) => !i.existingDisclosure);
    expect(open).toHaveLength(1);
    const path = (reference: string) => `preparation-sources/${reference}/financial-disclosure`;
    const roots = () => prisma.clientFinancialDisclosure.count({ where: { tenantId: tA } });
    const before = await roots();
    for (const actor of [dp, dl, yb]) {
      const missing = answer(await officePost(path('uydurma-basvuru'), actor));
      expect(answer(await officePost(path(open[0].preparationReference), actor))).toEqual(missing);
      expect(missing.status).toBe(404);
    }
    expect(await roots()).toBe(before);

    await officePost(path(open[0].preparationReference), hz).expect(201);
    expect(await roots()).toBe(before + 1);
  });

  it('hazırlama, dağıtım kararının kendi kimliğiyle çağrılan ikinci yol: aynı ret, aynı izin', async () => {
    await seedSource('hazirla-2');
    const prepare = (id: string, actor: string) =>
      request(app.getHttpServer()).post(`/collection-dispositions/${id}/financial-disclosure`).set('x-test-user', actor).send({});
    const roots = () => prisma.clientFinancialDisclosure.count({ where: { tenantId: tA } });
    const before = await roots();
    for (const actor of [dp, dm, dl, yb]) {
      const missing = answer(await prepare(`yok-${S}`, actor));
      expect(answer(await prepare(dispId('hazirla-2'), actor))).toEqual(missing);
      expect(missing.status).toBe(404);
    }
    expect(await roots()).toBe(before);
    await prepare(dispId('hazirla-2'), hz).expect(201);
    expect(await roots()).toBe(before + 1);
  });

  it('düzeltme ve yeni bildirim uçları da aynı kapsamdadır (var olan süzgeç korunur)', async () => {
    const published = await advance('duz', 'PUBLISHED');
    const before = await persisted(published);
    for (const [path, body] of [['corrections', { correctionReason: 'Sentetik gerekçe' }], ['reissue', {}]] as const) {
      const missing = answer(await officePost(`versions/yok-${S}/${path}`, dp, body));
      expect(answer(await officePost(`versions/${published}/${path}`, dp, body))).toEqual(missing);
      expect(missing.status).toBe(404);
    }
    expect(await persisted(published)).toEqual(before);
  });

  // ── Bayrak kapalı: bugünkü davranış ───────────────────────────────────────────────────────────────────────
  it('dosya kapsamı bayrağı kapalıyken davranış ve sayım değişmez: görevli olmayan onaycı işlem yapar, sayıma girer; başka büro yine 404 alır', async () => {
    process.env[CASE_VIEW_SCOPE_FLAG] = 'false';
    await appointApprovers(dm, dp);
    await seedSource('bayrak', 'yok');
    const id = (await command.createFromDisposition(tA, dispId('bayrak'), { userId: dp })).disclosureVersionId;
    await post(id, 'request-office-approval', hz).expect(201).expect((r) => {
      expect(r.body.independentApproverCount).toBe(2); // dm, dp (mali yetkililer; soru 51-B)
      expect(r.body).not.toHaveProperty('approversWithoutCaseAccess');
    });
    const missing = answer(await post(`yok-${S}`, 'complete-office-approval', yb));
    expect(answer(await post(id, 'complete-office-approval', yb))).toEqual(missing);
    expect(missing.status).toBe(404);
    await post(id, 'complete-office-approval', dm).expect(201);
    await post(id, 'request-content-approval', hz, { approvedRecipientEmail: recipient('bayrak') }).expect(201);
    await post(id, 'complete-content-approval', dp).expect(201);
    await post(id, 'publish', dm).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    await post(id, 'reverse', dp, { correctionReason: 'Sentetik geri alma gerekçesi' }).expect(201);
    expect((await versionRow(id)).status).toBe('REVERSED');
  });

  // ── Y-14 (O2 / 7. kural): avukat kartı pasif hesap onaycı değildir ─────────────────────────────────────────
  describe('Y-14 — hesabı etkin, avukat kartı pasif kişi mali bildirimde karar veremez ve yayımlayamaz', () => {
    const setCard = (userId: string, isActive: boolean) => prisma.lawyer.update({ where: { id: `lw-${userId}` }, data: { isActive } });
    /** Dosya kapsamı bu ölçümü ETKİLEMESİN: kapalı kapsamda ret yalnız kart kuralından gelir. */
    beforeEach(() => { process.env[CASE_VIEW_SCOPE_FLAG] = 'false'; });

    it.each(COMMANDS.filter((c) => !c.name.startsWith('request-')))('$name: kart pasifken 403 ve hiçbir kayıt / gönderim değişmez; kart etkinleşince aynı hesap işlemi yapar', async (c) => {
      const key = `y14-${COMMANDS.indexOf(c)}`;
      const id = await advance(key, c.stage);
      await c.prepare?.(id, key, c.allowed);
      const before = await persisted(id);
      const sent = providerCalls.length;
      await setCard(c.allowed, false);
      try {
        const denied = await post(id, c.name, c.allowed, c.body?.(key));
        expect([denied.status, denied.body.code]).toEqual([403, expect.stringMatching(/^DISCLOSURE_(APPROVAL|PUBLICATION)_NOT_ELIGIBLE$/)]);
        expect(await persisted(id)).toEqual(before);
        expect(providerCalls).toHaveLength(sent);
      } finally {
        await setCard(c.allowed, true);
      }
      await post(id, c.name, c.allowed, c.body?.(key)).expect(201).expect((r) => expect(r.body.status).toBe(c.result));
    });

    it('sayım kararla aynı kişileri sayar: bütün onaycı kartları pasifse 0; ekrandaki onay yetkisi de kapanır', async () => {
      const id = await advance('y14-sayim', 'DRAFT');
      const canComplete = async () => {
        const res = await request(app.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/versions/${id}`).set('x-test-user', mn).expect(200);
        return JSON.stringify(res.body).match(/"canCompleteOfficeApproval":(true|false)/)?.[1];
      };
      const approvers = [mn, p1, p2, dp, dm];
      await post(id, 'request-office-approval', hz).expect(201).expect((r) => expect(r.body.independentApproverCount).toBe(2)); // mn, p1 (soru 51-B)
      expect(await canComplete()).toBe('true');
      for (const userId of approvers) await setCard(userId, false);
      try {
        await post(id, 'request-office-approval', hz).expect(201).expect((r) => expect(r.body).toMatchObject({ replayed: true, independentApproverCount: 0 }));
        await post(id, 'complete-office-approval', mn).expect(403);
        expect(await canComplete()).toBe('false');
      } finally {
        for (const userId of approvers) await setCard(userId, true);
      }
      expect(await canComplete()).toBe('true');
      await post(id, 'complete-office-approval', mn).expect(201);
    });
  });
});
