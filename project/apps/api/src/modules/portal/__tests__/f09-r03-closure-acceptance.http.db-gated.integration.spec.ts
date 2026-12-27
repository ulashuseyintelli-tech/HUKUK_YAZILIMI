jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('F09 R03 kapanış kabulünde görüntü üretici yok'); } }));
// Hız sınırı bu kabulün dışındadır; gerçek modüllerin süreç ömürlü zamanlayıcıları kurulmaz (emsal: PR-8 kabulü).
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { ClientController } from '../../client/client.controller';
import { ClientService } from '../../client/client.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../../client-financial-disclosure/client-financial-disclosure-activation';
import { assertOfficeDisclosureProjectionSafe } from '../../client-financial-disclosure/client-financial-disclosure-office-contract';
import { CLIENT_DISCLOSURE_FORBIDDEN_FIELDS } from '../../client-financial-disclosure/client-financial-disclosure-projection.contract';
import { ClientFinancialDisclosureWriterService } from '../../client-financial-disclosure/client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureModule } from '../../client-financial-disclosure/client-financial-disclosure.module';
import { ClientFinancialDisclosureCommandService } from '../../client-settlement/client-financial-disclosure-command.service';
import { ClientFinancialDisclosureOfficeCommandController } from '../../client-settlement/client-financial-disclosure-office-command.controller';
import { DispositionPostingService } from '../../client-settlement/disposition-posting.service';
import { EmailProviderService } from '../../notification/email-provider.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { PoaService } from '../../poa/poa.service';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { PORTAL_PASSWORD_MIN_LENGTH } from '../dto/portal-password.dto';
import { PortalAuthGuard } from '../portal-auth.guard';
import { PortalController } from '../portal.controller';
import { PORTAL_MESSAGE_RECIPIENT_CLOSED, PortalService } from '../portal.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 R03 PR-10 — KAPANIŞ KABUL SENARYOSU (paket §8). Tek dosya, gerçek HTTP + gerçek Nest bileşimi + gerçek,
 * tek kullanımlık PostgreSQL 16.
 *
 * Bu dosya önceki dokuz birimin (PR-1 … PR-9) AYNI bileşimde birlikte çalıştığını ölçer; birimlerin kendi ayrıntılı
 * olumlu / olumsuz testleri kendi dosyalarındadır ve burada yinelenmez. Ölçülen birimler arası etkileşimler:
 *  - PR-3 kök işaretçisi taşıma × PR-5 portal kartı: geri alma + yeni bildirim + düzeltme sonrasında müvekkilin
 *    "güncel" ve "geçmiş" yüzeyi (gerçek portal oturumu ile) doğru sürümü ve o sürümün DEĞİŞMEYEN tutarlarını gösterir;
 *  - PR-1 kaynak kapısı / uyarısı × PR-3 çıkış yolları × PR-2 e-posta metni × PR-4 MANAGER onayı ve denetim zinciri;
 *  - PR-8 pasif müvekkil kapısı × FD portal okuması × PR-6 büro mesajı reddi × 4a (yeniden etkinleştirme portalı açmaz);
 *  - PR-6 / PR-7 / PR-9 portal büro yüzeyleri GERÇEK portal oturumu (JWT + `PortalAuthGuard`) ile birlikte.
 *
 * Sahte olan yalnız iki şeydir: büro kimlik taşıyıcısı (başlıktaki kullanıcı veritabanından GERÇEK okunur) ve e-posta
 * sağlayıcısının ağ çağrısı (yakalayıcı). Gerçek e-posta gönderilmez; bütün veri sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F09 R03 kapanış kabulü tek kullanımlık TEST_DATABASE_URL ister; SKIP kabul değildir');
const dbDescribe = url ? describe : describe.skip;

const PORTAL_PASSWORD = 'Sentetik8'; // tam asgari uzunluk + 1
const SHORT_PASSWORD = 'Abc1234'; // 7 karakter
const CORRECTION_PHRASE = 'önceki bildirimin düzeltilmiş hâlidir';
const REVERSE_REASON = 'Sentetik geri alma gerekçesi: kalem tutarları yeniden belirlendi';
const CORRECTION_REASON = 'Sentetik düzeltme gerekçesi: kesinti kalemi düzeltildi';
const CANCEL_REASON = 'Sentetik iptal gerekçesi: alıcı seçimi yeniden yapılacak';
const INTERNAL_NOTE = 'SENTETIK-IC-NOT-KABUL';
const PUBLIC_REASON = 'SENTETIK-MUVEKKIL-GEREKCE-KABUL';
const A = {
  VERSION_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_VERSION_CREATED',
  REISSUE_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_REISSUE_CREATED',
  CORRECTION_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_CREATED',
  OFFICE_REQUESTED: 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVAL_REQUESTED',
  OFFICE_APPROVED: 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVED',
  CONTENT_REQUESTED: 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVAL_REQUESTED',
  CONTENT_APPROVED: 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVED',
  SENT: 'CLIENT_FINANCIAL_DISCLOSURE_SENT',
  PUBLISHED: 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED',
  REVERSED: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED',
  SUPERSEDED: 'CLIENT_FINANCIAL_DISCLOSURE_SUPERSEDED',
  CANCELLED: 'CLIENT_FINANCIAL_DISCLOSURE_CANCELLED',
} as const;

dbDescribe('F09 R03 PR-10 — kapanış kabul senaryosu (gerçek HTTP, portal JWT, PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaService; let app: INestApplication;
  const flags: Record<string, string | undefined> = {};
  const originalRoot = process.env.HUKUK_DATA_ROOT;
  let root: string;
  /** FD yayın e-postaları (sahte sağlayıcı yakalayıcısı). */
  const fdMails: Array<{ to: string; subject: string; text: string }> = [];
  /** Portal şifre sıfırlama e-postaları (ayrı sahte yakalayıcı). */
  /** Sahte sağlayıcının davranışı: kabul / taşıma kesintisi (kanıt belirsiz) / kanıtlı kesin ret. */
  let providerMode: 'ok' | 'throw' | 'reject' = 'ok';
  const portalMails = { send: jest.fn(async () => ({ success: true, provider: 'kabul-sahte-yakalayici' })) };

  // Her testin kendi sentetik dünyası.
  let tenant: string; let foreign: string; let clientId: string; let caseId: string; let caseClientId: string;
  let fileNumber: string; let recipient: string; let portalEmail: string;
  let uPrep: string; let uReq: string; let uSel: string; let uM: string; let uP1: string; let uP2: string;
  let uViewer: string; let uOutsider: string; let uForeign: string;

  beforeAll(async () => {
    for (const flag of [CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG, CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG]) {
      flags[flag] = process.env[flag]; process.env[flag] = 'true';
    }
    root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'f09-kabul-')));
    process.env.HUKUK_DATA_ROOT = root;
    db = new PrismaService({ datasources: { db: { url } }, transactionOptions: { timeout: 20_000, maxWait: 20_000 } });
    await db.$connect();
    const audit = new AuditService(db);
    const approval = new OfficeApprovalService(db, audit);
    const email = new EmailProviderService({ get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined) } as unknown as ConfigService);
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      if (providerMode === 'throw') throw new Error('sentetik taşıma kesintisi');
      if (providerMode === 'reject') return { success: false, errorCode: 'SMTP_550', provider: 'smtp', deliveryOutcome: 'REJECTED' } as never;
      fdMails.push({ to: o.to, subject: o.subject, text: o.text ?? '' });
      return { success: true, messageId: `smtp-kabul-${fdMails.length}-${randomUUID()}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' } as never;
    });
    const module = await Test.createTestingModule({
      imports: [ClientFinancialDisclosureModule, PrismaModule, JwtModule.register({ secret: 'sentetik-kabul-test-imza-anahtari', signOptions: { expiresIn: '1h' } })],
      controllers: [PortalController, ClientController, ClientFinancialDisclosureOfficeCommandController],
      providers: [
        { provide: AuditService, useValue: audit }, { provide: OfficeApprovalService, useValue: approval },
        { provide: ClientService, useValue: new ClientService(db, audit, approval) },
        { provide: ClientIntakeLinkService, useValue: {} }, { provide: PoaService, useValue: {} },
        { provide: ClientFinancialDisclosurePortalService, useValue: new ClientFinancialDisclosurePortalService(db) },
        { provide: ConfigService, useValue: new ConfigService({ PUBLIC_PORTAL_BASE_URL: 'https://portal.test.invalid' }) },
        { provide: PortalService, useFactory: (jwt: JwtService, config: ConfigService) => new PortalService(db, jwt, audit, approval, config, portalMails as never), inject: [JwtService, ConfigService] },
        // İlk sürüm GERÇEK komut servisi + gerçek yazar + gerçek hazırlama yeterliliği kuralıyla üretilir.
        { provide: ClientFinancialDisclosureCommandService, useFactory: (writer: ClientFinancialDisclosureWriterService) =>
          new ClientFinancialDisclosureCommandService(db, writer, new DispositionPostingService(db, approval, {} as never)), inject: [ClientFinancialDisclosureWriterService] },
        PortalAuthGuard,
      ],
    })
      .overrideProvider(PrismaService).useValue(db)
      .overrideProvider(EmailProviderService).useValue(email)
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: async (ctx: any) => {
        const req = ctx.switchToHttp().getRequest(); const id = req.headers['x-test-user-id'];
        if (typeof id !== 'string') throw new UnauthorizedException();
        const user = await db.user.findUnique({ where: { id } });
        if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
      } })
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication(); app.useLogger(false);
    // `main.ts` ile AYNI seçenekler: DTO doğrulaması üretimdeki gibi çalışır.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close(); await db?.$disconnect();
    for (const [flag, value] of Object.entries(flags)) { if (value === undefined) delete process.env[flag]; else process.env[flag] = value; }
    // Yalnız bu dosyanın kendi boş dizinleri; özyinelemeli fiziksel silme yok.
    try { fs.rmdirSync(join(root, 'portal-documents')); } catch { /* hiç belge yüklenmediyse dizin yoktur */ }
    try { fs.rmdirSync(root); } catch { /* boş değilse bırakılır */ }
    if (originalRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = originalRoot;
  });

  const sql = (q: string) => db.$executeRawUnsafe(q);
  async function person(role: 'USER' | 'ADMIN' | 'VIEWER', rank: 'PARTNER' | 'MANAGER' | 'LAWYER' | null, onCase: boolean, tid = tenant) {
    const u = await db.user.create({ data: { tenantId: tid, role, email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Kabul Kullanıcı' } });
    if (rank) {
      const l = await db.lawyer.create({ data: { tenantId: tid, userId: u.id, name: 'Sentetik', surname: 'Kabul Avukat', lawyerRank: rank } });
      if (onCase) await db.caseLawyer.create({ data: { caseId, lawyerId: l.id } });
    }
    return u.id;
  }

  beforeEach(async () => {
    fdMails.length = 0; portalMails.send.mockClear(); providerMode = 'ok';
    tenant = `f09-kabul-test-${randomUUID()}`; foreign = `f09-kabul-yabanci-test-${randomUUID()}`;
    for (const id of [tenant, foreign]) await db.tenant.create({ data: { id, slug: id, name: 'Sentetik kabul bürosu' } });
    recipient = `alici-${randomUUID()}@example.test`; portalEmail = `portal-${randomUUID()}@example.test`;
    fileNumber = `KBL-${randomUUID().slice(0, 8)}`;
    clientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik Kabul', displayName: 'Sentetik Kabul Müvekkili', firstName: 'Sentetik', lastName: 'Kabul', email: portalEmail } })).id;
    caseId = (await db.case.create({ data: { tenantId: tenant, clientId, type: 'GENERAL_EXECUTION', fileNumber } })).id;
    caseClientId = (await db.caseClient.create({ data: { caseId, clientId } })).id;
    // 5a: FD alıcısı yalnız müvekkil iletişim kaydından seçilir.
    await db.clientContact.create({ data: { clientId, type: 'EMAIL', value: recipient } });
    uPrep = await person('USER', 'LAWYER', true); // hazırlayan; onaycı DEĞİL
    uReq = await person('USER', 'LAWYER', true); // ofis onayını isteyen; onaycı DEĞİL
    uSel = await person('USER', null, false); // alıcıyı seçen; avukat kaydı yok
    uM = await person('USER', 'MANAGER', true); // MANAGER onaycı
    uP1 = await person('USER', 'PARTNER', true);
    uP2 = await person('USER', 'PARTNER', true);
    uViewer = await person('VIEWER', 'PARTNER', true); // dosyaya bağlı olsa da salt okuyucu
    uOutsider = await person('ADMIN', null, false); // aynı kiracı, dosyaya bağlı değil
    uForeign = await person('USER', 'PARTNER', false, foreign);
    await proveTestIdentities(db, tenant, [uPrep, uReq, uSel, uM, uP1, uP2, uViewer, uOutsider]); // R06 / S34: onay iki kanıtlı kişi ister
    // Soru 17-B: bürodaki kişiler bu müvekkilde mali izinlidir. Soru 51-B: iki onayı veren uM ve uP2 büronun mali yetkilileridir.
    for (const userId of [uPrep, uReq, uSel, uM, uP1, uP2, uViewer, uOutsider]) await grantClientFinance(db, tenant, userId, clientId);
    await appointFinanceManager(db, tenant, uM);
    await appointSecondFinanceApprover(db, tenant, uP2);
  });

  afterEach(async () => {
    if (!tenant || !foreign) return;
    const tids = [tenant, foreign];
    // Bu testin yüklediği dosyalar (yalnız kendi kovası; özyinelemeli silme yok).
    const bucket = join(root, 'portal-documents', tenant);
    if (fs.existsSync(bucket)) {
      for (const name of fs.readdirSync(bucket)) { const p = join(bucket, name); if (fs.lstatSync(p).isFile()) fs.unlinkSync(p); }
      fs.rmdirSync(bucket);
    }
    await db.auditLog.deleteMany({ where: { tenantId: { in: tids } } });
    await db.taskHistoryEvent.deleteMany({ where: { tenantId: { in: tids } } });
    await db.task.deleteMany({ where: { tenantId: { in: tids } } });
    await db.portalMessage.deleteMany({ where: { tenantId: { in: tids } } });
    await db.portalNotification.deleteMany({ where: { clientId: { in: (await db.client.findMany({ where: { tenantId: { in: tids } }, select: { id: true } })).map((row) => row.id) } } });
    await db.portalDocument.deleteMany({ where: { tenantId: { in: tids } } });
    await db.clientLegalHold.deleteMany({ where: { tenantId: { in: tids } } });
    await db.permissionGrant.deleteMany({ where: { tenantId: { in: tids } } });
    await db.officeApprovalRequest.deleteMany({ where: { tenantId: { in: tids } } });
    await sql(`DELETE FROM "ClientFinancialDisclosureLine" WHERE "tenantId" = '${tenant}'`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = NULL WHERE "tenantId" = '${tenant}'`);
    await sql(`UPDATE "ClientFinancialDisclosureVersion" SET "supersedesVersionId" = NULL WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE "dispositionId" IN (SELECT "id" FROM "CollectionDisposition" WHERE "tenantId" = '${tenant}')`);
    await sql(`DELETE FROM "CollectionDisposition" WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "Collection" WHERE "tenantId" = '${tenant}'`);
    await db.clientContact.deleteMany({ where: { client: { tenantId: { in: tids } } } });
    await db.clientPortalUser.deleteMany({ where: { client: { tenantId: { in: tids } } } });
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: { in: tids } } } });
    await db.caseClient.deleteMany({ where: { case: { tenantId: { in: tids } } } });
    await db.case.deleteMany({ where: { tenantId: { in: tids } } });
    await db.client.deleteMany({ where: { tenantId: { in: tids } } });
    await db.lawyer.deleteMany({ where: { tenantId: { in: tids } } });
    await db.user.deleteMany({ where: { tenantId: { in: tids } } });
    for (const id of tids) await db.tenant.delete({ where: { id } });
  });

  // ── HTTP yardımcıları ─────────────────────────────────────────────────────────────────────────────────
  const server = () => http(app.getHttpServer());
  const office = (method: 'get' | 'post' | 'put' | 'delete', path: string, who: string | null, body?: object) => {
    const call = server()[method](path); const signed = who === null ? call : call.set('x-test-user-id', who);
    return body === undefined ? signed : signed.send(body);
  };
  const FD = '/client-financial-disclosures';
  const fdPost = (versionId: string, command: string, who: string, body?: object) => office('post', `${FD}/${versionId}/${command}`, who, body);
  const fdRead = (versionId: string, who: string, surface: '' | '/timeline' | '/preview' | '/recipients' = '') =>
    office('get', `${FD}/office/clients/${clientId}/versions/${versionId}${surface}`, who);
  const fdOffice = (versionId: string, command: 'corrections' | 'reissue', who: string, body?: object) =>
    office('post', `${FD}/office/clients/${clientId}/versions/${versionId}/${command}`, who, body);
  const login = (password = PORTAL_PASSWORD) => server().post('/portal/login').send({ email: portalEmail, password });
  const portal = (method: 'get' | 'post' | 'delete', path: string, token: string, body?: object) => {
    const call = server()[method](path).set('authorization', `Bearer ${token}`);
    return body === undefined ? call : call.send(body);
  };
  const binary = (res: any, done: (error: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('end', () => done(null, Buffer.concat(chunks)));
  };

  // ── Sentetik kaynak ve zincir yardımcıları ──────────────────────────────────────────────────────────────
  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (uydurma tutarlar). */
  async function seedSource() {
    const k = randomUUID();
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('kbl-col-${k}','${tenant}','${caseId}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'kbl-idem-${k}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('kbl-disp-${k}','${tenant}','${caseId}','kbl-col-${k}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${caseClientId}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('kbl-dl-${k}-a','kbl-disp-${k}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('kbl-dl-${k}-b','kbl-disp-${k}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
    return k;
  }
  /** Yayından sonra kaynak kalemleri değişir (durumlar aynı kalır; yalnız parmak izi değişir). */
  const changeSourceLines = async (k: string) => {
    await sql(`UPDATE "CollectionDispositionLine" SET "amount"=850.00 WHERE "id"='kbl-dl-${k}-a'`);
    await sql(`UPDATE "CollectionDispositionLine" SET "amount"=350.00 WHERE "id"='kbl-dl-${k}-b'`);
  };
  /** Büro ekranının yolu: hazırlama kaynakları → tek yönlü referans → "Finansal Bildirim Hazırla". */
  async function prepare(who = uPrep) {
    const sources = await office('get', `${FD}/office/clients/${clientId}/preparation-sources`, who).expect(200);
    const open = (sources.body.items as Array<{ preparationReference: string; canCreateFinancialDisclosure: boolean; existingDisclosure: unknown }>)
      .filter((item) => !item.existingDisclosure);
    expect(open).toHaveLength(1);
    expect(open[0].canCreateFinancialDisclosure).toBe(true);
    const created = await office('post', `${FD}/office/clients/${clientId}/preparation-sources/${open[0].preparationReference}/financial-disclosure`, who).expect(201);
    expect(created.body.data).toMatchObject({ version: 1, status: 'DRAFT', replayed: false });
    return { versionId: created.body.data.disclosureVersionId as string, sources: sources.body };
  }
  /** İki onay (üç ayrı kişi) + alıcı seçimi: talep eden uReq, ofis onaycısı MANAGER, alıcıyı seçen uSel, içerik onaycısı uP2. */
  async function approveBoth(versionId: string) {
    await fdPost(versionId, 'request-office-approval', uReq).expect(201);
    await fdPost(versionId, 'complete-office-approval', uM, {}).expect(201);
    await fdPost(versionId, 'request-content-approval', uSel, { approvedRecipientEmail: recipient }).expect(201);
    await fdPost(versionId, 'complete-content-approval', uP2).expect(201);
  }
  const publish = (versionId: string, who = uP1) => fdPost(versionId, 'publish', who);
  const versionRow = (id: string) => db.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } });
  const auditsOf = (id: string) => db.auditLog.findMany({ where: { tenantId: tenant, entityId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const rootOf = async (versionId: string) => {
    const { disclosureId } = await versionRow(versionId);
    return {
      root: await db.clientFinancialDisclosure.findUniqueOrThrow({ where: { id: disclosureId } }),
      versions: await db.clientFinancialDisclosureVersion.findMany({ where: { tenantId: tenant, disclosureId }, orderBy: { version: 'asc' } }),
    };
  };
  type Card = Record<string, any> & { disclosureId: string };
  const cards = async (token: string, surface: '' | '/history' = ''): Promise<Card[]> =>
    (await portal('get', `/portal/financial-disclosures${surface}`, token).expect(200)).body.items;
  /** Müvekkil kartı yalnız izinli alanları taşır; büro içi alan, kişi, alıcı adresi ve kaynak kimliği taşımaz. */
  const expectClientSafe = (payload: unknown, sourceKey: string) => {
    const text = JSON.stringify(payload);
    for (const card of (payload as Card[])) {
      for (const field of CLIENT_DISCLOSURE_FORBIDDEN_FIELDS) expect(Object.keys(card)).not.toContain(field);
    }
    for (const leak of [recipient, uPrep, uReq, uSel, uM, uP1, uP2, `kbl-col-${sourceKey}`, `kbl-disp-${sourceKey}`, tenant, clientId, 'sourceStatus', CANCEL_REASON]) {
      expect(text).not.toContain(leak);
    }
  };
  /** Portal hesabını büro açar (tercih 10: ilk şifre asgari 8) ve müvekkil GERÇEK girişle oturum alır. */
  async function openPortalAndLogin() {
    await office('post', '/portal/admin/create-user', uP1, { clientId, email: portalEmail, password: PORTAL_PASSWORD }).expect(201);
    return (await login().expect(201)).body.token as string;
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K1 ana akış: hazırla → ofis onayı (MANAGER) → içerik onayı → yayın + e-posta → portal kartı → kaynak değişimi uyarısı → geri al → yeni bildirim → yayın → düzeltme → yayın; portal güncel / geçmiş her adımda doğru', async () => {
    const key = await seedSource();

    // Portal hesabı — tercih 10: 7 karakterlik ilk şifre reddedilir, hesap oluşmaz; 8+ kabul edilir.
    expect(SHORT_PASSWORD).toHaveLength(PORTAL_PASSWORD_MIN_LENGTH - 1);
    await office('post', '/portal/admin/create-user', uP1, { clientId, email: portalEmail, password: SHORT_PASSWORD }).expect(400);
    expect(await db.clientPortalUser.count({ where: { clientId } })).toBe(0);
    const token = await openPortalAndLogin();
    expect(await cards(token)).toEqual([]);
    expect(await cards(token, '/history')).toEqual([]);

    // 1) HAZIRLA — büro ekranının yolu; ham kaynak kimliği yanıta çıkmaz.
    await office('post', `${FD}/office/clients/${clientId}/preparation-sources/uydurma-referans/financial-disclosure`, uPrep).expect(404);
    const { versionId: v1, sources } = await prepare();
    expect(JSON.stringify(sources)).not.toContain(key);
    expect(await auditsOf(v1)).toEqual([expect.objectContaining({ action: A.VERSION_CREATED, userId: uPrep, actorType: 'USER' })]);
    // Yayımlanmamış sürüm müvekkile hiçbir yüzeyde görünmez.
    expect(await cards(token)).toEqual([]);
    await portal('get', `/portal/financial-disclosures/${v1}`, token).expect(404);

    // 2) OFİS ONAYI — talep eden kendi talebini onaylayamaz; MANAGER onaycı talep kimliği taşımadan tamamlar (PR-4).
    await fdPost(v1, 'request-office-approval', uReq).expect(201);
    await fdPost(v1, 'complete-office-approval', uReq, {}).expect(403);
    await fdPost(v1, 'complete-office-approval', uPrep, {}).expect(403); // onaycı yeterliliği yok
    await fdRead(v1, uM).expect(200).expect((r) => expect(r.body.actions.canCompleteOfficeApproval).toBe(true));
    await fdPost(v1, 'complete-office-approval', uM, {}).expect(201).expect((r) => expect(r.body.status).toBe('OFFICE_APPROVED'));

    // 3) İÇERİK ONAYI + ALICI — 5a: alıcı yalnız iletişim kaydından; serbest adres reddedilir ve mühürlenmez.
    const options = await fdRead(v1, uSel, '/recipients').expect(200);
    expect(JSON.stringify(options.body)).toContain(recipient);
    const free = await fdPost(v1, 'request-content-approval', uSel, { approvedRecipientEmail: `serbest-${randomUUID()}@example.test` });
    expect(free.status).toBeGreaterThanOrEqual(400); expect(free.status).toBeLessThan(500);
    expect(await versionRow(v1)).toMatchObject({ status: 'OFFICE_APPROVED', approvedRecipientEmail: null, notificationContent: null });
    await fdPost(v1, 'request-content-approval', uSel, { approvedRecipientEmail: recipient }).expect(201);
    // Üç ayrılık: ofis onaycısı (uM) ve talep eden (uSel) içerik onayını veremez.
    await fdPost(v1, 'complete-content-approval', uM).expect(403);
    await fdPost(v1, 'complete-content-approval', uSel).expect(403);
    expect((await versionRow(v1)).status).toBe('CONTENT_APPROVAL_PENDING');
    await fdPost(v1, 'complete-content-approval', uP2).expect(201);
    const shown = (await fdRead(v1, uP1, '/preview').expect(200)).body.rendered as { subject: string; text: string };
    expect(fdMails).toHaveLength(0);

    // 4) YAYIN + E-POSTA METNİ (PR-2): onaycının gördüğü metin = giden metin; "Yayın tarihi" / "Henüz yayımlanmadı" yok.
    await publish(v1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    expect(fdMails).toHaveLength(1);
    expect(fdMails[0].to).toBe(recipient);
    expect({ subject: fdMails[0].subject, text: fdMails[0].text }).toEqual({ subject: shown.subject, text: shown.text });
    expect(fdMails[0].subject).toBe(`Müvekkil finansal bilgilendirmesi — Büro dosya no: ${fileNumber}`);
    for (const absent of ['Yayın tarihi', 'Henüz yayımlanmadı', CORRECTION_PHRASE]) expect(`${fdMails[0].subject}\n${fdMails[0].text}`).not.toContain(absent);
    // Denetim zinciri: her adım kendi kişisiyle (PR-4).
    const chain = (await auditsOf(v1)).map((row) => [row.action, row.userId]);
    for (const step of [[A.VERSION_CREATED, uPrep], [A.OFFICE_REQUESTED, uReq], [A.OFFICE_APPROVED, uM], [A.CONTENT_REQUESTED, uSel], [A.CONTENT_APPROVED, uP2], [A.PUBLISHED, uP1]]) {
      expect(chain).toContainEqual(step);
    }

    // 5) PORTAL KARTI (PR-5 verisi) — gerçek portal oturumu; tutarlar yayımlanan anlık görüntüden, yeniden hesap yok.
    const first = await cards(token);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      disclosureId: v1, version: 1, fileNumber, currency: 'TRY', totalCollected: '1200.00', clientNetAmount: '900.00',
      isCurrentEffective: true, isReversed: false, remittanceStatus: 'PUBLISHED', supersedesDisclosureId: null,
      supersededByDisclosureId: null, correctionReason: null, reversedAt: null,
    });
    expect(first[0].lines).toEqual([{ type: 'CLIENT_PAYABLE', amount: '900.00' }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '300.00' }]);
    expect(first[0].publishedAt).toEqual(expect.any(String));
    expectClientSafe(first, key);
    expect(await cards(token, '/history')).toEqual([]);
    await portal('get', `/portal/financial-disclosures/${v1}`, token).expect(200);
    // Dosya projeksiyonuna mali alan eklenmez (değişmez kural 5).
    const portalCases = (await portal('get', '/portal/cases', token).expect(200)).body;
    expect(portalCases).toHaveLength(1);
    for (const field of ['collections', 'payouts', 'ledgerEntries', 'dispositions']) expect(JSON.stringify(portalCases)).not.toContain(`"${field}"`);

    // 6) KAYNAK DEĞİŞİMİ UYARISI (PR-1, tercih 5): yalnız ofis okumasında, okuma anında; portal işareti ve otomatik geri alma yok.
    await fdRead(v1, uP1).expect(200).expect((r) => expect(r.body).toMatchObject({ status: 'PUBLISHED', sourceStatus: 'CURRENT', isCurrentEffective: true }));
    await changeSourceLines(key);
    const warned = await fdRead(v1, uP1).expect(200);
    expect(warned.body).toMatchObject({ status: 'PUBLISHED', sourceStatus: 'CHANGED' });
    expect(() => assertOfficeDisclosureProjectionSafe(warned.body)).not.toThrow();
    const stillShown = await cards(token);
    expect(stillShown).toEqual(first); // müvekkil yüzeyi DEĞİŞMEZ: aynı sürüm, aynı tutarlar, uyarı alanı yok
    expect((await versionRow(v1)).status).toBe('PUBLISHED');
    expect(fdMails).toHaveLength(1);

    // 7) GERİ AL — yalnız PUBLISHED sürümden, gerekçeyle; onaycı olmayan reddedilir.
    await fdPost(v1, 'reverse', uPrep, { correctionReason: REVERSE_REASON }).expect(403);
    const blank = await fdPost(v1, 'reverse', uP2, { correctionReason: '   ' });
    expect([400, 409]).toContain(blank.status);
    expect((await versionRow(v1)).status).toBe('PUBLISHED');
    await fdPost(v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201).expect((r) => expect(r.body.status).toBe('REVERSED'));
    expect((await auditsOf(v1)).find((row) => row.action === A.REVERSED)).toMatchObject({ userId: uP2, actorType: 'USER' });
    // Yerine yenisi gelmemiş geri alınmış bildirim: güncel yüzey boş, geçmişte gerekçesi ve tarihiyle görünür (tercih 7).
    expect(await cards(token)).toEqual([]);
    const reversedOnly = await cards(token, '/history');
    expect(reversedOnly).toHaveLength(1);
    expect(reversedOnly[0]).toMatchObject({
      disclosureId: v1, remittanceStatus: 'REVERSED', isReversed: true, isCurrentEffective: false, correctionReason: REVERSE_REASON,
      supersededByDisclosureId: null, clientNetAmount: '900.00',
    });
    expect(reversedOnly[0].reversedAt).toEqual(expect.any(String));
    expectClientSafe(reversedOnly, key);
    expect(fdMails).toHaveLength(1); // geri alma e-posta göndermez (K6 kapsam dışı)

    // 8) YENİ BİLDİRİM HAZIRLA (PR-3, tercih 2) — geri alınandan düzeltme açılmaz; yol yeni bildirimdir.
    await fdRead(v1, uPrep).expect(200).expect((r) => expect(r.body.actions).toMatchObject({ canPrepareNew: true, canCreateCorrection: false, canCancel: false }));
    await fdOffice(v1, 'corrections', uP1, { correctionReason: CORRECTION_REASON }).expect(409);
    await fdOffice(v1, 'reissue', uSel).expect(403); // hazırlamaya yetkili değil
    const v2 = (await fdOffice(v1, 'reissue', uPrep).expect(201)).body.disclosureVersionId as string;
    expect(await versionRow(v2)).toMatchObject({
      status: 'DRAFT', version: 2, supersedesVersionId: null, correctionReason: null, officeApprovalRequestId: null, officeApprovedById: null,
      contentApprovedById: null, approvedRecipientEmail: null, notificationContent: null, sendRequestedAt: null, providerMessageId: null,
    });
    // Taslak hazırlanırken müvekkil yüzeyi değişmez; kök işaretçisi yayına kadar taşınmaz.
    expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
    expect(await cards(token)).toEqual([]);
    expect(await cards(token, '/history')).toEqual(reversedOnly);
    // Eski onay ve eski alıcı mührü kullanılamaz: iki onay baştan.
    await publish(v2).expect(409);
    await fdPost(v2, 'complete-content-approval', uP2).expect(409);
    expect(fdMails).toHaveLength(1);
    await approveBoth(v2);
    await publish(v2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    expect(fdMails).toHaveLength(2);
    // Yeni bildirim düzeltme DEĞİLDİR: e-posta düzeltme ibaresi ve geri alma gerekçesi taşımaz.
    for (const absent of [CORRECTION_PHRASE, REVERSE_REASON, 'Yayın tarihi', 'Henüz yayımlanmadı']) expect(`${fdMails[1].subject}\n${fdMails[1].text}`).not.toContain(absent);

    // 9) PORTAL GÜNCEL / GEÇMİŞ (PR-3 işaretçi taşıma × PR-5 kartı): güncel = yeni sürüm ve GÜNCEL kaynağın tutarları;
    //    geçmiş = geri alınan sürüm ve onun yayımlandığı andaki DEĞİŞMEYEN tutarlar.
    expect((await rootOf(v1)).root.currentVersionId).toBe(v2);
    const second = await cards(token);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({
      disclosureId: v2, version: 2, fileNumber, totalCollected: '1200.00', clientNetAmount: '850.00', isCurrentEffective: true,
      isReversed: false, remittanceStatus: 'PUBLISHED', supersedesDisclosureId: null, correctionReason: null,
    });
    expect(second[0].lines).toEqual([{ type: 'CLIENT_PAYABLE', amount: '850.00' }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '350.00' }]);
    const historyAfterReissue = await cards(token, '/history');
    expect(historyAfterReissue.map((card) => card.disclosureId)).toEqual([v1]);
    expect(historyAfterReissue[0]).toMatchObject({ remittanceStatus: 'REVERSED', clientNetAmount: '900.00', correctionReason: REVERSE_REASON });
    await fdRead(v2, uP1).expect(200).expect((r) => expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true, sourceStatus: 'CURRENT' }));

    // 10) DÜZELT → YENİDEN YAYIMLA (CL-Z04 gerilemesi + PR-2 düzeltme ibaresi): yayınla atomik SUPERSEDED.
    const v3 = (await fdOffice(v2, 'corrections', uP1, { correctionReason: CORRECTION_REASON }).expect(201)).body.disclosureVersionId as string;
    expect(await versionRow(v3)).toMatchObject({ status: 'DRAFT', version: 3, supersedesVersionId: v2, correctionReason: CORRECTION_REASON });
    expect((await cards(token)).map((card) => card.disclosureId)).toEqual([v2]); // taslak müvekkile görünmez
    await approveBoth(v3);
    await publish(v3).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    expect(fdMails).toHaveLength(3);
    expect(fdMails[2].subject).toContain(CORRECTION_PHRASE);
    expect(fdMails[2].text).toContain(CORRECTION_PHRASE);
    expect(`${fdMails[2].subject}\n${fdMails[2].text}`).not.toContain(CORRECTION_REASON); // gerekçe e-postaya girmez
    const { root, versions } = await rootOf(v1);
    expect(versions.map((row) => [row.version, row.status, row.supersedesVersionId])).toEqual([[1, 'REVERSED', null], [2, 'SUPERSEDED', null], [3, 'PUBLISHED', v2]]);
    expect(root.currentVersionId).toBe(v3);
    // KI-230: yayımlayan / yerine geçiren kişi denetim kaydında.
    expect((await auditsOf(v3)).find((row) => row.action === A.PUBLISHED)).toMatchObject({ userId: uP1, actorType: 'USER' });
    expect((await db.auditLog.findMany({ where: { tenantId: tenant, action: A.SUPERSEDED } })).map((row) => row.userId)).toEqual([uP1]);

    const third = await cards(token);
    expect(third).toHaveLength(1);
    expect(third[0]).toMatchObject({ disclosureId: v3, version: 3, isCurrentEffective: true, remittanceStatus: 'PUBLISHED', supersedesDisclosureId: v2, correctionReason: CORRECTION_REASON });
    const finalHistory = await cards(token, '/history');
    expect(finalHistory.map((card) => card.disclosureId).sort()).toEqual([v1, v2].sort());
    expect(finalHistory.find((card) => card.disclosureId === v2)).toMatchObject({ remittanceStatus: 'CORRECTED', isCurrentEffective: false, supersededByDisclosureId: v3, clientNetAmount: '850.00' });
    expect(finalHistory.find((card) => card.disclosureId === v1)).toMatchObject({ remittanceStatus: 'REVERSED', clientNetAmount: '900.00' });
    expectClientSafe([...third, ...finalHistory], key);

    // Ofis zaman çizelgesi güvenli projeksiyondur (kişi adı / kimliği / alıcı adresi yüzeye çıkmaz).
    const timeline = await fdRead(v3, uP1, '/timeline').expect(200);
    expect(() => assertOfficeDisclosureProjectionSafe(timeline.body)).not.toThrow();
    for (const leak of [recipient, uP1, uP2, uM]) expect(JSON.stringify(timeline.body)).not.toContain(leak);
    // Kiracı sınırı: başka kiracının onaycısı bu bildirimi okuyamaz.
    await fdRead(v3, uForeign).expect(404);
    // Salt okuyucu yazamaz.
    await fdPost(v3, 'reverse', uViewer, { correctionReason: REVERSE_REASON }).expect(403).expect((r) => expect(r.body.code).toBe('VIEWER_WRITE_DENIED'));
    expect((await versionRow(v3)).status).toBe('PUBLISHED');
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K2 iptal kolu: hazırla → gerekçeli iptal → yeniden hazırla → iki YENİ onay → yayımla; iptal edilen sürüm müvekkile hiç görünmez, e-posta tek', async () => {
    const key = await seedSource();
    const token = await openPortalAndLogin();
    const { versionId: v1 } = await prepare();
    await fdPost(v1, 'request-office-approval', uReq).expect(201);
    const requestId = (await versionRow(v1)).officeApprovalRequestId as string;

    // İptal aktörü = FD onaycı yeterliliği; gerekçe ve beklenen durum zorunlu.
    await fdPost(v1, 'cancel', uPrep, { reason: CANCEL_REASON, expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(403);
    await fdPost(v1, 'cancel', uViewer, { reason: CANCEL_REASON, expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(403);
    await fdPost(v1, 'cancel', uForeign, { reason: CANCEL_REASON, expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(404); // F09 K10: varlık sızdırmayan ret
    await fdPost(v1, 'cancel', uP1, { reason: '   ', expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(400);
    await fdPost(v1, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'DRAFT' }).expect(409); // ekran eski durumu gösteriyor
    expect((await versionRow(v1)).status).toBe('OFFICE_APPROVAL_PENDING');
    await fdPost(v1, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(201)
      .expect((r) => expect(r.body).toEqual({ disclosureVersionId: v1, previousStatus: 'OFFICE_APPROVAL_PENDING', status: 'CANCELLED', replayed: false }));

    // Bağlı ofis onayı talebi AYNI işlemde kapandı; denetim kaydı kişi + gerekçe.
    expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ status: 'CANCELLED', approverUserId: null });
    const cancelAudit = (await auditsOf(v1)).filter((row) => row.action === A.CANCELLED);
    expect(cancelAudit).toHaveLength(1);
    expect(cancelAudit[0]).toMatchObject({ userId: uP1, actorType: 'USER' });
    expect(cancelAudit[0].metadata).toMatchObject({ reason: CANCEL_REASON, previousStatus: 'OFFICE_APPROVAL_PENDING' });
    // İptal sonrası eski talep tüketilemez; hiçbir ilerleme komutu çalışmaz.
    await fdPost(v1, 'complete-office-approval', uM, {}).expect(409);
    await publish(v1).expect(409);
    // İptal gerekçesi müvekkile gösterilen alana yazılmaz; müvekkil iptal edilen sürümü hiçbir yüzeyde görmez.
    expect((await versionRow(v1)).correctionReason).toBeNull();
    for (const surface of ['', '/history'] as const) expect(await cards(token, surface)).toEqual([]);
    await portal('get', `/portal/financial-disclosures/${v1}`, token).expect(404);

    // Yeniden hazırla: aynı kök, yeni sürüm; iki onay ve alıcı baştan.
    await fdRead(v1, uPrep).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(true));
    const v2 = (await fdOffice(v1, 'reissue', uPrep).expect(201)).body.disclosureVersionId as string;
    expect((await versionRow(v2)).disclosureId).toBe((await versionRow(v1)).disclosureId);
    await fdPost(v2, 'complete-office-approval', uM, { approvalRequestId: requestId }).expect(409); // eski talep yeni sürümde geçmez
    // Üç ayrılık iptalle delinmez: bu kez talebi uP1 açar; uP1 kendi talebini onaylayamaz.
    await fdPost(v2, 'request-office-approval', uP1).expect(201);
    await fdPost(v2, 'complete-office-approval', uP1, {}).expect(403);
    await fdPost(v2, 'complete-office-approval', uM, {}).expect(201);
    await fdPost(v2, 'request-content-approval', uSel, { approvedRecipientEmail: recipient }).expect(201);
    await fdPost(v2, 'complete-content-approval', uM).expect(403); // ofis onaycısı içerik onayı veremez
    await fdPost(v2, 'complete-content-approval', uP2).expect(201);
    expect(fdMails).toHaveLength(0);
    await publish(v2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    expect(fdMails).toHaveLength(1);

    const { root, versions } = await rootOf(v1);
    expect(versions.map((row) => [row.version, row.status])).toEqual([[1, 'CANCELLED'], [2, 'PUBLISHED']]);
    expect(root.currentVersionId).toBe(v2);
    const current = await cards(token);
    expect(current.map((card) => card.disclosureId)).toEqual([v2]);
    expect(current[0]).toMatchObject({ version: 2, isCurrentEffective: true, remittanceStatus: 'PUBLISHED', correctionReason: null });
    expect(await cards(token, '/history')).toEqual([]);
    expectClientSafe(current, key);
    // Yayımlanmış sürüm iptal edilemez.
    await fdPost(v2, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'CONTENT_APPROVED' }).expect(409);
    expect((await versionRow(v2)).status).toBe('PUBLISHED');
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K3 pasif müvekkil (PR-8 × FD okuması × PR-6 × 4a): açık oturum, giriş, şifre sıfırlama, FD / mesaj / belge okuması ve büro mesajı reddedilir; yeniden etkinleştirme portalı açmaz', async () => {
    await seedSource();
    const token = await openPortalAndLogin();
    const { versionId } = await prepare();
    await approveBoth(versionId);
    await publish(versionId).expect(201);
    const READS = ['/portal/cases', '/portal/financial-disclosures', '/portal/financial-disclosures/history', `/portal/financial-disclosures/${versionId}`, '/portal/messages', '/portal/messages/unread-count', '/portal/documents', '/portal/notifications'];
    for (const path of READS) await portal('get', path, token).expect(200);
    await office('post', `/portal/admin/messages/${clientId}`, uP1, { content: 'Sentetik büro mesajı (aktif müvekkil)' }).expect(201);
    const garbage = await portal('get', '/portal/cases', 'sentetik.gecersiz.isaret').expect(401);

    // 4a: müvekkil büro ekranından pasifleştirilir → portal hesabı AYNI işlemde kapanır.
    await office('delete', `/clients/${clientId}`, uP1).expect(200);
    expect(await db.client.findUniqueOrThrow({ where: { id: clientId }, select: { isActive: true, hasPortalAccess: true } })).toEqual({ isActive: false, hasPortalAccess: false });
    expect((await db.clientPortalUser.findUniqueOrThrow({ where: { clientId } })).isActive).toBe(false);

    const before = { messages: await db.portalMessage.count({ where: { tenantId: tenant } }), notifications: await db.portalNotification.count({ where: { clientId } }) };
    await login().expect(401);
    for (const path of READS) {
      const denied = await portal('get', path, token).expect(401);
      expect(denied.body).toEqual(garbage.body); // müvekkil durumu yanıta yansımaz
      expect(JSON.stringify(denied.body)).not.toContain(versionId);
    }
    await portal('post', '/portal/messages', token, { content: 'Sentetik müvekkil mesajı (pasif)' }).expect(401);
    portalMails.send.mockClear();
    await server().post('/portal/forgot-password').send({ email: portalEmail }).expect(201, { success: true });
    expect(portalMails.send).not.toHaveBeenCalled();
    // Tercih 11: pasif müvekkile büro mesajı yazılamaz; iş kaydı oluşmaz. Geçmiş büro tarafından okunur kalır.
    await office('post', `/portal/admin/messages/${clientId}`, uP1, { content: 'Sentetik büro mesajı (pasif müvekkil)' }).expect(409)
      .expect((r) => expect(r.body.code).toBe(PORTAL_MESSAGE_RECIPIENT_CLOSED));
    expect({ messages: await db.portalMessage.count({ where: { tenantId: tenant } }), notifications: await db.portalNotification.count({ where: { clientId } }) }).toEqual(before);
    await office('get', `/portal/admin/messages/${clientId}`, uP1).expect(200).expect((r) => expect(r.body.messages).toHaveLength(1));
    // Büronun FD okuması pasiflikten etkilenmez (yayımlanmış sürüm değişmez).
    await fdRead(versionId, uP1).expect(200).expect((r) => expect(r.body.status).toBe('PUBLISHED'));

    // Yeniden etkinleştirme portalı AÇMAZ (4a): giriş, eski oturum, FD okuması ve büro mesajı kapalı kalır.
    const version = (await db.client.findUniqueOrThrow({ where: { id: clientId } })).version;
    await office('put', `/clients/${clientId}`, uP1, { expectedVersion: version, isActive: true }).expect(200);
    expect(await db.client.findUniqueOrThrow({ where: { id: clientId }, select: { isActive: true, hasPortalAccess: true } })).toEqual({ isActive: true, hasPortalAccess: false });
    await login().expect(401);
    for (const path of READS) await portal('get', path, token).expect(401);
    await office('post', `/portal/admin/messages/${clientId}`, uP1, { content: 'Sentetik büro mesajı (portal kapalı)' }).expect(409)
      .expect((r) => expect(r.body.code).toBe(PORTAL_MESSAGE_RECIPIENT_CLOSED));
    // Büro portalı BİLEREK yeniden açarsa (yeni şifre, asgari 8) yeni oturum çalışır; eski oturum geçersiz kalır.
    await office('post', '/portal/admin/create-user', uP1, { clientId, email: portalEmail, password: SHORT_PASSWORD }).expect(400);
    await office('post', '/portal/admin/create-user', uP1, { clientId, email: portalEmail, password: `${PORTAL_PASSWORD}-yeni` }).expect(201);
    await portal('get', '/portal/financial-disclosures', token).expect(401);
    const fresh = (await login(`${PORTAL_PASSWORD}-yeni`).expect(201)).body.token as string;
    expect((await cards(fresh)).map((card) => card.disclosureId)).toEqual([versionId]);
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K4 belge (PR-9 × PR-6 × 4b × 4c): müvekkil yükler → büro listede görür → kapsam içi kişi açar → reddeder → müvekkil yalnız kendisine yazılan gerekçeyi görür; karar denetim kaydı yazar; saklama altındaki belge silinmez', async () => {
    const token = await openPortalAndLogin();
    const bytes = Buffer.from('%PDF-sentetik kabul belgesi; gercek veri icermez');
    const upload = (title: string) => server().post('/portal/documents/upload').set('authorization', `Bearer ${token}`)
      .field('type', 'DIGER').field('title', title).field('caseId', caseId).attach('file', bytes, { filename: 'sentetik-asil-ad.pdf', contentType: 'application/pdf' });

    const uploaded = await upload('SENTETIK-BASLIK-KABUL').expect(201);
    const documentId = uploaded.body.id as string;
    expect(JSON.stringify(uploaded.body)).not.toContain(root);
    expect(Object.keys(uploaded.body)).not.toContain('filePath');
    // Desteklenmeyen tür reddedilir; kayıt ve dosya oluşmaz.
    await server().post('/portal/documents/upload').set('authorization', `Bearer ${token}`).field('title', 'x')
      .attach('file', Buffer.from('<html></html>'), { filename: 'sentetik.html', contentType: 'text/html' }).expect(400);
    expect(await db.portalDocument.count({ where: { tenantId: tenant } })).toBe(1);

    // Büro inceleme listesi (PR-6): müvekkil adı + dosya numarası; depolama ve iç inceleme alanı yok.
    const pending = await office('get', '/portal/admin/documents/pending', uP1).expect(200);
    expect(pending.body).toHaveLength(1);
    expect(pending.body[0]).toMatchObject({ id: documentId, client: { id: clientId, displayName: 'Sentetik Kabul Müvekkili' }, case: { id: caseId, fileNumber } });
    for (const leak of [root, 'filePath', 'portal-documents', 'reviewNote']) expect(JSON.stringify(pending.body)).not.toContain(leak);
    expect((await office('get', '/portal/admin/documents/pending', uForeign).expect(200)).body).toEqual([]);

    // Büro belgeyi AÇAR (PR-9): kiracı + nesne kapsamı; görüntüleme hiçbir kaydı değiştirmez.
    const snapshot = async () => ({
      documents: await db.portalDocument.findMany({ where: { tenantId: tenant }, orderBy: { id: 'asc' } }),
      notifications: await db.portalNotification.count({ where: { clientId } }),
      audits: await db.auditLog.count({ where: { tenantId: tenant, entityType: 'PortalDocument' } }),
    });
    const beforeView = await snapshot();
    const content = (who: string | null, id = documentId) => office('get', `/portal/admin/documents/${id}/content`, who);
    const opened = await content(uP1).buffer(true).parse(binary).expect(200);
    expect(Buffer.compare(opened.body, bytes)).toBe(0);
    expect(opened.headers['content-type']).toBe('application/pdf');
    expect(opened.headers['x-content-type-options']).toBe('nosniff');
    expect(opened.headers['content-disposition']).toBe('attachment; filename="belge.pdf"');
    expect(JSON.stringify(opened.headers)).not.toContain('sentetik-asil-ad');
    await content(null).expect(401);
    await content(uForeign).expect(404); // başka kiracı
    await content(uOutsider).expect(404); // aynı kiracı, dosyaya bağlı değil (ADMIN kısayolu yok)
    await content(uViewer).expect(403); // salt okuyucu
    expect(await snapshot()).toEqual(beforeView);

    // Karar: salt okuyucu ve başka kiracı veremez; ret iç not + müvekkile gösterilen gerekçe AYRI (4c).
    await office('post', `/portal/admin/documents/${documentId}/reject`, uViewer, { clientRejectionReason: PUBLIC_REASON }).expect(403);
    await office('post', `/portal/admin/documents/${documentId}/reject`, uForeign, { clientRejectionReason: PUBLIC_REASON }).expect(404);
    expect(await snapshot()).toEqual(beforeView);
    await office('post', `/portal/admin/documents/${documentId}/reject`, uP1, { note: INTERNAL_NOTE, clientRejectionReason: PUBLIC_REASON }).expect(201);
    await office('post', `/portal/admin/documents/${documentId}/approve`, uP2, {}).expect(409); // ikinci karar yok
    const decisionAudits = await db.auditLog.findMany({ where: { tenantId: tenant, entityType: 'PortalDocument', entityId: documentId } });
    expect(decisionAudits).toHaveLength(1);
    expect(decisionAudits[0]).toMatchObject({ action: 'REJECT', userId: uP1, actorType: 'USER', decisionResult: 'SUCCESS' });
    for (const leak of [INTERNAL_NOTE, PUBLIC_REASON, 'SENTETIK-BASLIK-KABUL', 'sentetik-asil-ad', root]) expect(JSON.stringify(decisionAudits)).not.toContain(leak);

    // Müvekkil gerekçeyi görür; iç notu hiçbir yüzeyde görmez.
    const documents = (await portal('get', '/portal/documents', token).expect(200)).body;
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ id: documentId, status: 'REJECTED' });
    const notifications = (await portal('get', '/portal/notifications', token).expect(200)).body as Array<{ type: string; message: string }>;
    const rejection = notifications.filter((row) => row.type === 'BELGE');
    expect(rejection).toHaveLength(1);
    expect(rejection[0].message).toContain(PUBLIC_REASON);
    for (const body of [documents, notifications]) expect(JSON.stringify(body)).not.toContain(INTERNAL_NOTE);

    // 4b: hukuki saklama altındaki BEKLEYEN belge müvekkilce silinemez; saklama yokken bekleyen belge silinir.
    const removable = (await upload('SENTETIK-SILINEBILIR').expect(201)).body.id as string;
    const held = (await upload('SENTETIK-SAKLAMADA').expect(201)).body.id as string;
    await portal('delete', `/portal/documents/${removable}`, token).expect(200);
    await db.clientLegalHold.create({ data: { tenantId: tenant, clientId, scopeType: 'CLIENT', status: 'ACTIVE', reason: 'Sentetik saklama', placedByUserId: uP1, placedAt: new Date() } });
    const heldRow = await db.portalDocument.findUniqueOrThrow({ where: { id: held } });
    await portal('delete', `/portal/documents/${held}`, token).expect(409).expect((r) => expect(r.body.code).toBe('PORTAL_DOCUMENT_LEGAL_HOLD'));
    expect(await db.portalDocument.findUniqueOrThrow({ where: { id: held } })).toEqual(heldRow);
    expect(fs.readFileSync(heldRow.filePath).equals(bytes)).toBe(true);
    // Saklama altındaki belge büro tarafından görüntülenebilir.
    await content(uP1, held).buffer(true).parse(binary).expect(200);
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K5 mesajlar (PR-6 × PR-7 × 4d): 56 mesajlı yazışmada liste en yeni 50 kaydı verir, eski sayfa imleçle okunur; açılan TEK mesaj okundu olur; büro yüzeyi izinli alan + yetki kapısı', async () => {
    const token = await openPortalAndLogin();
    const base = Date.parse('2026-03-01T08:00:00.000Z');
    const seeded = Array.from({ length: 55 }, (_, i) => ({
      id: `kbl-${tenant.slice(-8)}-${String(i).padStart(3, '0')}`, clientId, tenantId: tenant, caseId, senderType: 'OFFICE', senderId: uP1,
      senderName: 'Sentetik', content: `KABUL-SENTETIK-${i}`, isRead: false, createdAt: new Date(base + i * 1000),
    }));
    await db.portalMessage.createMany({ data: seeded });
    const foreignClient = await db.client.create({ data: { tenantId: foreign, type: 'PERSON', name: 'Sentetik yabancı', displayName: 'Sentetik yabancı' } });
    const foreignMessage = await db.portalMessage.create({ data: { clientId: foreignClient.id, tenantId: foreign, senderType: 'OFFICE', senderId: uForeign, senderName: 'Sentetik', content: 'KABUL-YABANCI' } });

    // Büro yeni mesaj yazar (PR-6): salt okuyucu, başka kiracı ve geçersiz içerik reddedilir; iş kaydı oluşmaz.
    const send = (who: string | null, body: object) => office('post', `/portal/admin/messages/${clientId}`, who, body);
    await send(uViewer, { content: 'Sentetik' }).expect(403).expect((r) => expect(r.body.code).toBe('VIEWER_WRITE_DENIED'));
    await send(uForeign, { content: 'Sentetik' }).expect(404);
    await send(null, { content: 'Sentetik' }).expect(401);
    for (const body of [{}, { content: '' }, { content: '   ' }, { content: 42 }, { content: 'Sentetik', senderId: uP2 }]) await send(uP1, body).expect(400);
    expect(await db.portalMessage.count({ where: { tenantId: tenant } })).toBe(55);
    const sent = await send(uP1, { content: 'KABUL-EN-YENI-BURO-MESAJI', caseId }).expect(201);
    for (const leak of ['tenantId', 'senderId', 'clientId']) expect(Object.keys(sent.body)).not.toContain(leak);

    // Müvekkil listesi (PR-7): en yeni 50, artan sıra; 56. (en yeni) mesaj görünür; en eski 6 ilk sayfada yok.
    const count = async () => (await portal('get', '/portal/messages/unread-count', token).expect(200)).body.count as number;
    expect(await count()).toBe(56);
    const page = (await portal('get', '/portal/messages', token).expect(200)).body as Array<{ id: string; content: string; isRead: boolean }>;
    expect(page).toHaveLength(50);
    expect(page[49]).toMatchObject({ id: sent.body.id, content: 'KABUL-EN-YENI-BURO-MESAJI', isRead: false });
    expect(page.slice(0, 49).map((row) => row.id)).toEqual(seeded.slice(6).map((row) => row.id));
    // Listeleme okundu yapmaz (4d).
    expect(await count()).toBe(56);
    // İmleç: eski sayfa; yinelemesiz ve eksiksiz. İstemci sayfa boyunu belirleyemez.
    const older = (await portal('get', `/portal/messages?before=${encodeURIComponent(page[0].id)}`, token).expect(200)).body as Array<{ id: string }>;
    expect(older.map((row) => row.id)).toEqual(seeded.slice(0, 6).map((row) => row.id));
    expect((await portal('get', `/portal/messages?before=${encodeURIComponent(older[0].id)}`, token).expect(200)).body).toEqual([]);
    expect((await portal('get', '/portal/messages?limit=500&take=500', token).expect(200)).body).toHaveLength(50);
    await portal('get', `/portal/messages?before=${foreignMessage.id}`, token).expect(404); // başka kiracının mesajı imleç olamaz
    await portal('get', '/portal/messages?before=', token).expect(400);

    // Açılan TEK mesaj okundu olur; sayaç yalnız bir azalır; denetim kaydı müvekkil hesabıyla.
    await portal('post', '/portal/messages/mark-read', token, {}).expect(400); // toplu okundu yok
    await portal('post', '/portal/messages/mark-read', token, { messageId: foreignMessage.id }).expect(404);
    await portal('post', '/portal/messages/mark-read', token, { messageId: sent.body.id }).expect(201);
    expect(await count()).toBe(55);
    expect((await db.portalMessage.findMany({ where: { tenantId: tenant, isRead: true } })).map((row) => row.id)).toEqual([sent.body.id]);
    const portalUser = await db.clientPortalUser.findUniqueOrThrow({ where: { clientId } });
    const readAudits = () => db.auditLog.findMany({ where: { tenantId: tenant, entityType: 'PortalMessage', action: 'READ' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect(await readAudits()).toEqual([expect.objectContaining({ entityId: sent.body.id, actorType: 'EXTERNAL', metadata: expect.objectContaining({ readerType: 'CLIENT', portalUserId: portalUser.id }) })]);

    // Müvekkil yazar: geçersiz içerik reddedilir; geçerli mesaj büro listesinin SONUNDA görünür.
    for (const body of [{}, { content: '' }, { content: 42 }]) await portal('post', '/portal/messages', token, body).expect(400);
    const fromClient = await portal('post', '/portal/messages', token, { content: 'KABUL-MUVEKKIL-MESAJI', caseId }).expect(201);
    const officeList = await office('get', `/portal/admin/messages/${clientId}`, uP1).expect(200);
    expect(Object.keys(officeList.body).sort()).toEqual(['client', 'messages']);
    expect(officeList.body.client).toEqual({ id: clientId, displayName: 'Sentetik Kabul Müvekkili' }); // yalnız referans + görünen ad
    expect(officeList.body.messages).toHaveLength(50);
    expect(officeList.body.messages[49]).toMatchObject({ id: fromClient.body.id, senderType: 'CLIENT', isRead: false });
    await office('get', `/portal/admin/messages/${clientId}`, uForeign).expect(404);
    const unreadForOffice = async () => (await office('get', '/portal/admin/messages/clients', uP1).expect(200)).body.find((row: { id: string }) => row.id === clientId)?.unreadCount;
    expect(await unreadForOffice()).toBe(1);
    // Büro açar: salt okuyucu ve kapsam dışı kullanıcı okundu yapamaz; dosyanın avukatı yapar.
    const openByOffice = (who: string) => office('post', `/portal/admin/messages/${clientId}/${fromClient.body.id}/read`, who, {});
    await openByOffice(uViewer).expect(403);
    const outsider = await openByOffice(uOutsider);
    expect([403, 404]).toContain(outsider.status);
    expect(await unreadForOffice()).toBe(1);
    await openByOffice(uP1).expect(201);
    expect(await unreadForOffice()).toBe(0);
    const audits = await readAudits();
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({ entityId: fromClient.body.id, userId: uP1, actorType: 'USER' });
    // Müvekkilin sayacı büronun okumasından etkilenmez.
    expect(await count()).toBe(55);
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K6 durum → çıkış yolu matrisi: on bir durumun her birinde ofis okumasının sunduğu eylemler (yetkili onaycı gözüyle) birleşik ağaçta ölçülür; bağsız (ilk) sürümde çıkışsız kalan tek durum kanıtı belirsiz gönderimdir (K1); bağlı düzeltme kolu K7 testindedir', async () => {
    /** Yetkili onaycı (uP2; soru 51-B: ikinci mali yetkili. Talep eden / ofis onaycısı / alıcıyı seçen DEĞİL) için açık olan eylemlerin sıralı listesi. */
    const open = async (versionId: string) => {
      const body = (await fdRead(versionId, uP2).expect(200)).body as { status: string; actions: Record<string, boolean> };
      return { status: body.status, open: Object.keys(body.actions).filter((key) => body.actions[key] === true).sort() };
    };

    // A kaynağı: ilerleme zinciri + yayın + düzeltme + geri alma.
    await seedSource();
    const { versionId: a1 } = await prepare();
    expect(await open(a1)).toEqual({ status: 'DRAFT', open: ['canCancel', 'canRequestOfficeApproval'] });
    await fdPost(a1, 'request-office-approval', uReq).expect(201);
    expect(await open(a1)).toEqual({ status: 'OFFICE_APPROVAL_PENDING', open: ['canCancel', 'canCompleteOfficeApproval'] });
    await fdPost(a1, 'complete-office-approval', uM, {}).expect(201);
    expect(await open(a1)).toEqual({ status: 'OFFICE_APPROVED', open: ['canCancel', 'canRequestContentApproval'] });
    await fdPost(a1, 'request-content-approval', uSel, { approvedRecipientEmail: recipient }).expect(201);
    expect(await open(a1)).toEqual({ status: 'CONTENT_APPROVAL_PENDING', open: ['canCancel', 'canCompleteContentApproval'] });
    await fdPost(a1, 'complete-content-approval', uP2).expect(201);
    expect(await open(a1)).toEqual({ status: 'CONTENT_APPROVED', open: ['canCancel', 'canPublish'] });
    await publish(a1).expect(201);
    expect(await open(a1)).toEqual({ status: 'PUBLISHED', open: ['canCreateCorrection', 'canReverse', 'canSupersede'] });
    const a2 = (await fdOffice(a1, 'corrections', uP1, { correctionReason: CORRECTION_REASON }).expect(201)).body.disclosureVersionId as string;
    // Açık düzeltme taslağı varken yayımlanmış sürümden ikinci düzeltme açılmaz; geri alma yolu durur.
    expect((await open(a1)).open).not.toContain('canCreateCorrection');
    await approveBoth(a2);
    await publish(a2).expect(201);
    expect(await open(a1)).toEqual({ status: 'SUPERSEDED', open: [] }); // terminal
    await fdPost(a2, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201);
    expect(await open(a2)).toEqual({ status: 'REVERSED', open: ['canPrepareNew'] });
    expect(await open(a1)).toEqual({ status: 'SUPERSEDED', open: [] });

    // B kaynağı: iptal → canlı sürüm yok → yeni bildirim hazırla.
    await seedSource();
    const { versionId: b1 } = await prepare();
    await fdPost(b1, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'DRAFT' }).expect(201);
    expect(await open(b1)).toEqual({ status: 'CANCELLED', open: ['canPrepareNew'] });

    // C kaynağı: sağlayıcı çağrısı kesilir → gönderim sahiplenilmiş, kanıt belirsiz → hiçbir çıkış sunulmaz (K1 bloğu).
    await seedSource();
    const { versionId: c1 } = await prepare();
    await approveBoth(c1);
    const sentBefore = fdMails.length;
    providerMode = 'throw';
    expect((await publish(c1)).status).toBeGreaterThanOrEqual(500);
    providerMode = 'ok';
    expect(await open(c1)).toEqual({ status: 'SEND_PENDING', open: [] });
    await publish(c1).expect(409);
    await fdPost(c1, 'retry-publication', uP1).expect(409);
    await fdPost(c1, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'SEND_PENDING' }).expect(409);
    await fdOffice(c1, 'reissue', uPrep).expect(409);
    expect(fdMails.length).toBe(sentBefore); // kör yeniden gönderim yok
    expect((await versionRow(c1)).status).toBe('SEND_PENDING');

    // D kaynağı: kanıtlı kesin ret → yalnız yeniden gönderim açılır; iptal kapalı (bir kez sahiplenildi).
    await seedSource();
    const { versionId: d1 } = await prepare();
    await approveBoth(d1);
    providerMode = 'reject';
    await publish(d1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
    providerMode = 'ok';
    expect(await open(d1)).toEqual({ status: 'SEND_FAILED', open: ['canRetryPublication'] });
    // SEND_FAILED iptal edilebilir durumlar kümesinde yoktur (istek biçimi reddi); eski bir ekranın "onaylandı" beklentisi de 409 alır.
    await fdPost(d1, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'SEND_FAILED' }).expect(400);
    await fdPost(d1, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'CONTENT_APPROVED' }).expect(409);
    expect((await versionRow(d1)).status).toBe('SEND_FAILED');
    await fdPost(d1, 'retry-publication', uP2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    expect(fdMails.length).toBe(sentBefore + 1);
  });
  // ════════════════════════════════════════════════════════════════════════════════════════════════════
  it('K7 kanıtlı kesin retle SEND_FAILED kalan DÜZELTME sürümü varken ebeveyn geri alınırsa kök çıkışsız kalmaz: ya geri alma reddedilir ya da sonrasında en az bir çıkış (yeniden gönderim / iptal / yeni bildirim) çalışır (tercih 2)', async () => {
    const actionsOf = async (versionId: string) => {
      const body = (await fdRead(versionId, uP1).expect(200)).body as { status: string; actions: Record<string, boolean> };
      return { status: body.status, open: Object.keys(body.actions).filter((key) => body.actions[key] === true).sort() };
    };
    await seedSource();
    const { versionId: v1 } = await prepare();
    await approveBoth(v1);
    await publish(v1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    const v2 = (await fdOffice(v1, 'corrections', uP1, { correctionReason: CORRECTION_REASON }).expect(201)).body.disclosureVersionId as string;
    await approveBoth(v2);
    // Sağlayıcı kanıtlı kesin ret verir: e-posta GİTMEDİ; düzeltme sürümü SEND_FAILED, ebeveyn hâlâ güncel yayın.
    providerMode = 'reject';
    await publish(v2).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
    providerMode = 'ok';
    const sentBefore = fdMails.length;
    expect(sentBefore).toBe(1);
    expect(await actionsOf(v2)).toEqual({ status: 'SEND_FAILED', open: ['canRetryPublication'] });
    expect(await versionRow(v2)).toMatchObject({ status: 'SEND_FAILED', supersedesVersionId: v1 });
    expect((await versionRow(v1)).status).toBe('PUBLISHED');

    const reverse = await fdPost(v1, 'reverse', uP2, { correctionReason: REVERSE_REASON });
    if (reverse.status === 409) {
      // Seçenek (a): gönderimi bir kez sahiplenilmiş düzeltmesi olan sürüm geri alınmaz; düzeltmenin çıkışı yeniden gönderimdir.
      expect((await versionRow(v1)).status).toBe('PUBLISHED');
      await fdPost(v2, 'retry-publication', uP2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(fdMails.length).toBe(sentBefore + 1);
      expect((await rootOf(v2)).root.currentVersionId).toBe(v2);
      return;
    }
    expect(reverse.status).toBe(201);
    expect((await versionRow(v1)).status).toBe('REVERSED');
    // Geri alma kabul edildiyse kökte bir daha bildirim çıkarılabilmelidir. Yollar sırayla denenir; ilk açılan yeter.
    const offered = (await actionsOf(v2)).open;
    const exits: Record<string, number> = {};
    const attempts: Array<[string, () => Promise<{ status: number }>]> = [
      ['retry-publication (v2)', async () => fdPost(v2, 'retry-publication', uP2)],
      ['cancel (v2)', async () => fdPost(v2, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'SEND_FAILED' })],
      ['reissue (v2)', async () => fdOffice(v2, 'reissue', uPrep)],
      ['reissue (v1)', async () => fdOffice(v1, 'reissue', uPrep)],
    ];
    for (const [name, run] of attempts) {
      exits[name] = (await run()).status;
      if (exits[name] === 201) break;
    }
    // Kırmızıysa çıktı dört yolun da durum kodunu ve ekranın sunduğu eylemleri gösterir.
    expect(`${Object.values(exits).includes(201) ? 'çıkış var' : 'ÇIKIŞ YOK'} ${JSON.stringify({ offered, exits })}`).toMatch(/^çıkış var /);
  });
});
