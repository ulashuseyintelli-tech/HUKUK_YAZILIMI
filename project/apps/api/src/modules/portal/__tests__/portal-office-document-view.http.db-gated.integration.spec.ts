/**
 * F09 R03 PR-9 — büro belgeyi görerek karar verir (tercih 13; paket §7-13). HTTP düzeyi + gerçek, tek kullanımlık PostgreSQL.
 *
 * Ölçülenler:
 *  - `GET /portal/admin/documents/:id/content` kiracı + müvekkil nesne kapsamına (`assertClientObjectScope`) bağlıdır:
 *    dosyanın avukatı ve görme yetkili personeli belgeyi alır; başka kiracı, dosyaya bağlı olmayan kullanıcı (ADMIN dahil),
 *    salt okuyucu (VIEWER), pasif ve bulunmayan kullanıcı reddedilir; ret yanıtı belgenin varlığını ayırt ettirmez;
 *  - içerik türü saklanan (istemci beyanı) `mimeType`'tan DEĞİL, sunucu denetimli uzantıdan sabit eşlemeyle gelir;
 *    `nosniff` + `attachment`; depolama yolu, saklanan ad ve asıl dosya adı yanıta girmez;
 *  - görüntüleme salt okumadır (belge, bildirim, denetim, dosya değişmez);
 *  - belge kararı (onay / ret) AYNI İŞLEMDE denetim kaydı yazar (kişi + karar); iç not ve müvekkile gösterilen gerekçe
 *    metni denetim kaydına girmez (4c ayrımı); denetim yazılamazsa karar da geri alınır; tek kazanan = tek denetim kaydı;
 *  - 4b gerilemesi: hukuki saklama altındaki bekleyen belge görüntülenir ama silinmez.
 *
 * Bütün veri sentetiktir. Kimlik taşıyıcıları (JWT / portal oturumu) sahte kimlikle değiştirilir; rota üzerindeki
 * `ViewerWriteDenyGuard` ve servis içindeki nesne kapsamı GERÇEK çalışır.
 */
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PortalService } from '../portal.service';
import { PortalController } from '../portal.controller';
import { PortalAuthGuard } from '../portal-auth.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { AuditService } from '../../audit/audit.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Portal office document view acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

// Yanıtta / denetim kaydında ASLA görünmemesi gereken sentetik işaretler.
const STORED_NAME = 'portal-sentetik-pr9.pdf';
const ORIGINAL_STEM = 'SENTETIK-ASIL-AD-PR9'; // uzantısız gövde de aranır (kısmi sızıntı yakalansın)
const ORIGINAL_NAME = `${ORIGINAL_STEM}.pdf`;
const INTERNAL_NOTE = 'SENTETIK-IC-NOT-PR9';
const PUBLIC_REASON = 'SENTETIK-MUVEKKIL-GEREKCE-PR9';
const TITLE = 'SENTETIK-BASLIK-PR9';
const NOT_FOUND = { statusCode: 404, message: 'Belge bulunamadı', error: 'Not Found' };

dbDescribe('F09 R03 PR-9 — büro belge görüntüleme ve karar denetim kaydı (HTTP + PostgreSQL)', () => {
  let a: PrismaService;
  let app: INestApplication;
  let root: string;
  let bucket: string;
  let target: string;
  let tenantId: string;
  let foreignTenantId: string;
  let clientId: string;
  let caseId: string;
  let otherCaseId: string;
  let documentId: string;
  let lawyerUserId: string;
  let staffUserId: string;
  let unrelatedAdminId: string;
  let viewerUserId: string;
  let foreignUserId: string;
  const originalRoot = process.env.HUKUK_DATA_ROOT;
  const bytes = Buffer.from('%PDF-sentetik PR-9 belgesi; gercek veri icermez');
  const service = (db: PrismaService = a) => new PortalService(db, {} as any, new AuditService(db), {} as any, {} as any, {} as any);

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } });
    await a.$connect();
    // Kimlik: kiracı ve rol "belirteçten", kullanıcı kimliği başlıktan gelir; DB'deki rol / bağ GERÇEK okunur.
    const identity = { canActivate(context: any) {
      const req = context.switchToHttp().getRequest(); const principal = req.headers['x-test-principal'];
      if (principal === 'portal') req.portalUser = { id: 'sentetik-portal-hesabi', clientId, tenantId };
      else if (principal === 'staff' || principal === 'viewer' || principal === 'foreign-staff') req.user = {
        tenantId: principal === 'foreign-staff' ? foreignTenantId : tenantId,
        id: req.headers['x-test-actor-id'], role: principal === 'viewer' ? 'VIEWER' : 'ADMIN', name: 'Sentetik Personel',
      };
      else throw new UnauthorizedException(); return true;
    } };
    // Gerçek servis; her çağrı o anki bağlantıyla kurulur.
    const commands = new Proxy({}, { get: (_t, key) => (typeof (PortalService.prototype as any)[key] === 'function'
      ? (...args: any[]) => (service() as any)[key](...args) : undefined) });
    const module = await Test.createTestingModule({ controllers: [PortalController], providers: [
      { provide: PortalService, useValue: commands }, { provide: ClientFinancialDisclosurePortalService, useValue: {} },
    ] }).overrideGuard(PortalAuthGuard).useValue(identity).overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication(); await app.init(); await app.listen(0, '127.0.0.1');
  });

  const user = async (tenant: string, role: 'ADMIN' | 'USER' | 'VIEWER', extra: Record<string, unknown> = {}) =>
    (await a.user.create({ data: { tenantId: tenant, role, email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Kullanıcı', ...extra } as any })).id;
  const lawyerOn = async (userId: string, onCase: string) => {
    const lawyer = await a.lawyer.create({ data: { tenantId, userId, name: 'Sentetik', surname: 'Avukat' } });
    await a.caseLawyer.create({ data: { caseId: onCase, lawyerId: lawyer.id } });
    return lawyer.id;
  };
  const staffOn = async (userId: string, onCase: string, canView: boolean) => {
    const member = await a.staffMember.create({ data: { tenantId, userId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'SEKRETER' } as any });
    await a.caseStaff.create({ data: { caseId: onCase, staffMemberId: member.id, roleOnCase: 'KONTROL', canView } });
    return member.id;
  };

  beforeEach(async () => {
    tenantId = `pr9-test-${randomUUID()}`; foreignTenantId = `pr9-foreign-test-${randomUUID()}`;
    await a.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik büro PR9' } });
    await a.tenant.create({ data: { id: foreignTenantId, slug: foreignTenantId, name: 'Sentetik yabancı büro PR9' } });
    clientId = (await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Müvekkil', displayName: 'Sentetik Müvekkil' } })).id;
    caseId = (await a.case.create({ data: { tenantId, clientId, type: 'GENERAL_EXECUTION', fileNumber: `PR9-${randomUUID()}` } })).id;
    otherCaseId = (await a.case.create({ data: { tenantId, clientId, type: 'GENERAL_EXECUTION', fileNumber: `PR9-BASKA-${randomUUID()}` } })).id;
    await a.caseClient.create({ data: { caseId, clientId } });
    await a.caseClient.create({ data: { caseId: otherCaseId, clientId } });
    lawyerUserId = await user(tenantId, 'ADMIN'); await lawyerOn(lawyerUserId, caseId);
    staffUserId = await user(tenantId, 'USER'); await staffOn(staffUserId, caseId, true);
    unrelatedAdminId = await user(tenantId, 'ADMIN');
    viewerUserId = await user(tenantId, 'VIEWER'); await lawyerOn(viewerUserId, caseId); // dosyaya bağlı olsa da salt okuyucu
    foreignUserId = await user(foreignTenantId, 'ADMIN');
    root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'f09-pr9-portal-doc-')));
    process.env.HUKUK_DATA_ROOT = root;
    bucket = join(root, 'portal-documents', tenantId); fs.mkdirSync(bucket, { recursive: true });
    target = join(bucket, STORED_NAME); fs.writeFileSync(target, bytes);
    documentId = (await a.portalDocument.create({ data: {
      tenantId, clientId, type: 'DIGER', title: TITLE, fileName: ORIGINAL_NAME, filePath: target, fileSize: bytes.length, mimeType: 'application/pdf',
    } })).id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const tenants = [tenantId, foreignTenantId];
    await a.portalNotification.deleteMany({ where: { clientId } });
    await a.portalDocument.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.clientLegalHold.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.caseStaff.deleteMany({ where: { caseId: { in: [caseId, otherCaseId] } } });
    await a.caseLawyer.deleteMany({ where: { caseId: { in: [caseId, otherCaseId] } } });
    await a.caseClient.deleteMany({ where: { caseId: { in: [caseId, otherCaseId] } } });
    await a.case.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.staffMember.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.lawyer.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.client.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.tenant.deleteMany({ where: { id: { in: tenants } } });
    // Yalnız bu testin kendi dosyaları ve boşalan dizinleri; özyinelemeli fiziksel silme yok.
    for (const name of fs.readdirSync(bucket)) { const p = join(bucket, name); if (fs.lstatSync(p).isFile()) fs.unlinkSync(p); else fs.rmdirSync(p); }
    fs.rmdirSync(bucket); fs.rmdirSync(join(root, 'portal-documents')); fs.rmdirSync(root);
    if (originalRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = originalRoot;
  });
  afterAll(async () => { await app?.close(); await a.$disconnect(); });

  /** İş kayıtlarının ve dosyaların tam görüntüsü: okuma / ret hâlinde önce ve sonra birebir aynı kalmalıdır. */
  async function snapshot() {
    return {
      documents: await a.portalDocument.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      notifications: await a.portalNotification.findMany({ where: { clientId }, orderBy: { id: 'asc' } }),
      holds: await a.clientLegalHold.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId: { in: [tenantId, foreignTenantId] } }, orderBy: { id: 'asc' } }),
      files: fs.readdirSync(bucket).sort().map(name => ({ name, bytes: fs.lstatSync(join(bucket, name)).isFile() ? fs.readFileSync(join(bucket, name)).toString('hex') : 'directory' })),
    };
  }
  const binary = (res: any, done: (error: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('end', () => done(null, Buffer.concat(chunks)));
  };
  const view = (actorId: string | null = lawyerUserId, principal = 'staff', id = documentId) => {
    const request = http(app.getHttpServer()).get(`/portal/admin/documents/${id}/content`);
    return actorId === null ? request : request.set('x-test-principal', principal).set('x-test-actor-id', actorId);
  };
  const decide = (kind: 'approve' | 'reject', body: unknown = {}, actorId: string | null = lawyerUserId, principal = 'staff', id = documentId) => {
    const request = http(app.getHttpServer()).post(`/portal/admin/documents/${id}/${kind}`);
    return (actorId === null ? request : request.set('x-test-principal', principal).set('x-test-actor-id', actorId)).send(body as any);
  };
  /** Ret yanıtı hiçbir depolama / dosya adı / müvekkil izini taşımaz. */
  const expectNoLeak = (response: { text: string; headers: Record<string, string> }) => {
    const text = `${response.text} ${JSON.stringify(response.headers)}`;
    for (const value of [root, bucket, STORED_NAME, ORIGINAL_NAME, TITLE, clientId, tenantId, 'portal-documents']) expect(text).not.toContain(value);
  };

  it('Türkçe harfli dosya adı: kayıtta, müvekkil listesinde ve büro inceleme listesinde okunur; eski kayıt değişmez', async () => {
    const fileName = 'Şubat ödeme çizelgesi – İğdır.pdf';
    const uploaded = await http(app.getHttpServer()).post('/portal/documents/upload').set('x-test-principal', 'portal')
      .attach('file', bytes, { filename: fileName, contentType: 'application/pdf' }).expect(201);
    expect(uploaded.body).toMatchObject({ fileName, title: fileName });
    expect(await a.portalDocument.findUniqueOrThrow({ where: { id: uploaded.body.id } })).toMatchObject({ fileName, title: fileName, fileSize: bytes.length });
    const mine = await http(app.getHttpServer()).get('/portal/documents').set('x-test-principal', 'portal').expect(200);
    expect(mine.body).toContainEqual(expect.objectContaining({ id: uploaded.body.id, fileName }));
    const pending = await http(app.getHttpServer()).get('/portal/admin/documents/pending').set('x-test-principal', 'staff').set('x-test-actor-id', lawyerUserId).expect(200);
    expect(pending.body).toContainEqual(expect.objectContaining({ id: documentId, fileName: ORIGINAL_NAME }));
  });

  describe('görüntüleme — kiracı + nesne kapsamı', () => {
    it('dosyanın avukatı belgeyi alır: baytlar birebir, sabit tür, nosniff, attachment; hiçbir kayıt değişmez', async () => {
      const before = await snapshot();
      const response = await view().buffer(true).parse(binary).expect(200);
      expect(Buffer.compare(response.body, bytes)).toBe(0);
      expect(response.headers['content-type']).toBe('application/pdf');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-disposition']).toBe('attachment; filename="belge.pdf"');
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.headers['content-length']).toBe(String(bytes.length));
      const headers = JSON.stringify(response.headers);
      for (const value of [root, STORED_NAME, ORIGINAL_NAME, clientId, tenantId]) expect(headers).not.toContain(value);
      expect(await snapshot()).toEqual(before);
    });

    it('görme yetkili dosya personeli alır; canView=false personel alamaz', async () => {
      await view(staffUserId).buffer(true).parse(binary).expect(200);
      await a.caseStaff.updateMany({ where: { caseId }, data: { canView: false } });
      const denied = await view(staffUserId).expect(404);
      expect(denied.body).toEqual(NOT_FOUND); expectNoLeak(denied);
    });

    it('kimliksiz istek 401', async () => {
      await view(null).expect(401);
    });

    it('başka kiracı personeli reddedilir; yanıt belgenin varlığını ve hiçbir izini taşımaz', async () => {
      const before = await snapshot();
      const foreign = await view(foreignUserId, 'foreign-staff').expect(404);
      expect(foreign.body).toEqual(NOT_FOUND); expectNoLeak(foreign);
      // Bu kiracının kullanıcısı başka kiracı belirteciyle (kiracı uyuşmazlığı) de belgeye ulaşamaz.
      const mismatched = await view(lawyerUserId, 'foreign-staff').expect(403);
      expect(mismatched.body.code).toBe('CLIENT_READ_DENIED'); expectNoLeak(mismatched);
      expect(await snapshot()).toEqual(before);
    });

    it('aynı kiracıda dosyaya bağlı olmayan kullanıcı (ADMIN dahil) reddedilir; bulunmayan belgeyle aynı yanıt', async () => {
      const before = await snapshot();
      const outOfScope = await view(unrelatedAdminId).expect(404);
      const missing = await view(unrelatedAdminId, 'staff', 'bulunmayan-belge').expect(404);
      const missingInScope = await view(lawyerUserId, 'staff', 'bulunmayan-belge').expect(404);
      expect(outOfScope.body).toEqual(NOT_FOUND); expect(missing.body).toEqual(NOT_FOUND); expect(missingInScope.body).toEqual(NOT_FOUND);
      expectNoLeak(outOfScope);
      expect(await snapshot()).toEqual(before);
    });

    it('salt okuyucu (VIEWER), pasif ve bulunmayan kullanıcı 403; belge var / yok ayrımı yapılamaz', async () => {
      const before = await snapshot();
      for (const id of [documentId, 'bulunmayan-belge']) {
        // Belirteç rolü ADMIN görünse bile DB rolü VIEWER olan kullanıcı reddedilir (mevcut assertClientObjectScope davranışı).
        for (const principal of ['viewer', 'staff']) {
          const denied = await view(viewerUserId, principal, id).expect(403);
          expect(denied.body.code).toBe('CLIENT_READ_DENIED'); expectNoLeak(denied);
        }
        expect((await view('bulunmayan-kullanici', 'staff', id).expect(403)).body.code).toBe('CLIENT_READ_DENIED');
      }
      await a.user.update({ where: { id: lawyerUserId }, data: { isActive: false } });
      for (const id of [documentId, 'bulunmayan-belge']) expect((await view(lawyerUserId, 'staff', id).expect(403)).body.code).toBe('CLIENT_READ_DENIED');
      expect(await snapshot()).toEqual(before);
    });

    it('pasif avukat profili kapsam vermez (404)', async () => {
      await a.lawyer.updateMany({ where: { userId: lawyerUserId }, data: { isActive: false } });
      expect((await view().expect(404)).body).toEqual(NOT_FOUND);
    });

    it('belge bir dosyaya bağlıysa aktör O dosyada olmalıdır', async () => {
      await a.portalDocument.update({ where: { id: documentId }, data: { caseId: otherCaseId } });
      expect((await view().expect(404)).body).toEqual(NOT_FOUND); // aktör yalnız ilk dosyada
      await a.portalDocument.update({ where: { id: documentId }, data: { caseId } });
      await view().buffer(true).parse(binary).expect(200);
    });
  });

  describe('görüntüleme — içerik ve depolama güvenliği', () => {
    it('saklanan (istemci beyanı) mimeType kullanılmaz: text/html beyanlı .pdf yine application/pdf + attachment + nosniff', async () => {
      await a.portalDocument.update({ where: { id: documentId }, data: { mimeType: 'text/html' } });
      const response = await view().buffer(true).parse(binary).expect(200);
      expect(response.headers['content-type']).toBe('application/pdf');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-disposition']).toBe('attachment; filename="belge.pdf"');
    });

    it.each([
      ['.png', 'image/png', 'belge.png'],
      ['.jpg', 'image/jpeg', 'belge.jpg'],
      ['.jpeg', 'image/jpeg', 'belge.jpeg'],
      ['.docx', 'application/octet-stream', 'belge.docx'],
      ['.doc', 'application/octet-stream', 'belge.doc'],
      // İzinli listede olmayan uzantı (eski / elle konmuş kayıt): betik çalıştırabilecek tür ASLA üretilmez, uzantı yansıtılmaz.
      ['.html', 'application/octet-stream', 'belge'],
      ['.svg', 'application/octet-stream', 'belge'],
      ['', 'application/octet-stream', 'belge'],
    ])('uzantı "%s" → %s (%s); beyan edilen tür ne olursa olsun', async (ext, type, name) => {
      const stored = join(bucket, `portal-sentetik-tur${ext}`); fs.writeFileSync(stored, bytes);
      await a.portalDocument.update({ where: { id: documentId }, data: { filePath: stored, mimeType: 'text/html', fileName: `x${ext || '.html'}` } });
      const response = await view().buffer(true).parse(binary).expect(200);
      expect(response.headers['content-type']).toBe(type);
      expect(response.headers['content-disposition']).toBe(`attachment; filename="${name}"`);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(Buffer.compare(response.body, bytes)).toBe(0);
    });

    it('kova dışındaki yol, başka kiracının kovası, diskte olmayan dosya ve dizin → 404; iç yol sızmaz', async () => {
      const outside = join(root, 'kova-disi.pdf'); fs.writeFileSync(outside, bytes);
      const foreignBucket = join(root, 'portal-documents', foreignTenantId); fs.mkdirSync(foreignBucket);
      const foreignFile = join(foreignBucket, 'yabanci.pdf'); fs.writeFileSync(foreignFile, bytes);
      const directory = join(bucket, 'dizin.pdf'); fs.mkdirSync(directory);
      try {
        for (const filePath of [outside, foreignFile, join(bucket, 'yok.pdf'), directory, join(bucket, '..', '..', 'kova-disi.pdf'), '']) {
          await a.portalDocument.update({ where: { id: documentId }, data: { filePath } });
          const response = await view().expect(404);
          expect(response.body).toEqual({ statusCode: 404, message: 'Dosya bulunamadı', error: 'Not Found' });
          expectNoLeak(response); expect(response.text).not.toContain('kova-disi'); expect(response.text).not.toContain('yabanci');
        }
      } finally {
        fs.unlinkSync(outside); fs.unlinkSync(foreignFile); fs.rmdirSync(foreignBucket);
      }
    });

    it('rota kapısı: JwtAuthGuard (salt okuma ucu; yazma kapısı gerekmez, kapsam serviste)', () => {
      const handler = (PortalController.prototype as any).viewDocumentForOffice;
      expect(typeof handler).toBe('function');
      expect(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []).toEqual([JwtAuthGuard]);
    });
  });

  describe('belge kararı — aynı işlemde denetim kaydı', () => {
    it('onay: tam bir denetim kaydı (kişi + karar)', async () => {
      await decide('approve', { note: INTERNAL_NOTE }).expect(201);
      const after = await snapshot();
      expect(after.documents[0]).toMatchObject({ status: 'APPROVED', reviewedBy: lawyerUserId, reviewNote: INTERNAL_NOTE });
      expect(after.notifications).toHaveLength(1);
      expect(after.audits).toHaveLength(1);
      expect(after.audits[0]).toMatchObject({
        tenantId, entityType: 'PortalDocument', entityId: documentId, action: 'APPROVE', userId: lawyerUserId,
        actorType: 'USER', decisionResult: 'SUCCESS', oldValues: { status: 'PENDING' }, newValues: { status: 'APPROVED' },
        metadata: { clientId, internalNotePresent: true, clientRejectionReasonPresent: false },
      });
    });

    it('ret: denetim kaydı kararı ve kişiyi taşır; iç not, müvekkil gerekçesi, başlık, dosya adı ve yol kayda girmez (4c)', async () => {
      await a.portalDocument.update({ where: { id: documentId }, data: { caseId } });
      await decide('reject', { note: INTERNAL_NOTE, clientRejectionReason: `  ${PUBLIC_REASON}  ` }).expect(201);
      const after = await snapshot();
      // 4c sözleşmesi aynen: iç not belge satırında, müvekkil gerekçesi yalnız bildirimin ayrı alanında.
      expect(after.documents[0]).toMatchObject({ status: 'REJECTED', reviewedBy: lawyerUserId, reviewNote: INTERNAL_NOTE });
      expect(after.notifications).toHaveLength(1);
      expect(after.notifications[0]).toMatchObject({ clientRejectionReason: PUBLIC_REASON });
      expect(JSON.stringify(after.notifications)).not.toContain(INTERNAL_NOTE);
      expect(after.audits).toHaveLength(1);
      expect(after.audits[0]).toMatchObject({
        entityType: 'PortalDocument', entityId: documentId, action: 'REJECT', userId: lawyerUserId, actorType: 'USER', decisionResult: 'SUCCESS',
        oldValues: { status: 'PENDING' }, newValues: { status: 'REJECTED' },
        metadata: { clientId, caseId, internalNotePresent: true, clientRejectionReasonPresent: true },
      });
      const text = JSON.stringify(after.audits);
      for (const value of [INTERNAL_NOTE, PUBLIC_REASON, TITLE, ORIGINAL_STEM, STORED_NAME, root]) expect(text).not.toContain(value);
    });

    it('notsuz / gerekçesiz ret: bayraklar false', async () => {
      await decide('reject', {}).expect(201);
      const audits = (await snapshot()).audits;
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ action: 'REJECT', metadata: { clientId, internalNotePresent: false, clientRejectionReasonPresent: false } });
    });

    it('denetim kaydı yazılamazsa karar ve bildirim de geri alınır', async () => {
      const failing = new Proxy(a, { get(db, key) {
        if (key === '$transaction') return (fn: any, options: any) => db.$transaction(tx => fn(new Proxy(tx, { get(inner, name) {
          const delegate = (inner as any)[name];
          if (name !== 'auditLog') return typeof delegate === 'function' ? delegate.bind(inner) : delegate;
          return new Proxy(delegate, { get(obj, op) {
            const method = obj[op]; if (op !== 'create') return typeof method === 'function' ? method.bind(obj) : method;
            return async (...args: any[]) => { await method.apply(obj, args); throw new Error('injected-db-failure'); };
          } });
        } })), options);
        const value = (db as any)[key]; return typeof value === 'function' ? value.bind(db) : value;
      } }) as PrismaService;
      const before = await snapshot();
      for (const approved of [true, false]) {
        await expect(service(failing).reviewDocument(documentId, tenantId, lawyerUserId, approved, INTERNAL_NOTE)).rejects.toThrow('injected-db-failure');
        expect(await snapshot()).toEqual(before);
      }
      expect(before.documents[0].status).toBe('PENDING');
    });

    it('eşzamanlı iki karar: tek kazanan, tek bildirim, TEK denetim kaydı; kaybeden 409 kayıt bırakmaz', async () => {
      const results = await Promise.all([decide('approve'), decide('reject', { clientRejectionReason: PUBLIC_REASON }, staffUserId)]);
      expect(results.map(result => result.status).sort()).toEqual([201, 409]);
      const after = await snapshot();
      expect(after.notifications).toHaveLength(1);
      expect(after.audits).toHaveLength(1);
      const approvedWon = results[0].status === 201;
      expect(after.documents[0]).toMatchObject({ status: approvedWon ? 'APPROVED' : 'REJECTED', reviewedBy: approvedWon ? lawyerUserId : staffUserId });
      expect(after.audits[0]).toMatchObject({ action: approvedWon ? 'APPROVE' : 'REJECT', userId: approvedWon ? lawyerUserId : staffUserId });
    });

    it('reddedilen karar istekleri denetim kaydı ve iş kaydı bırakmaz (400 / 401 / VIEWER 403 / başka kiracı 404 / ikinci karar 409)', async () => {
      const before = await snapshot();
      await decide('reject', { clientRejectionReason: '   ' }).expect(400);
      await decide('approve', { note: 42 }).expect(400);
      await decide('approve', {}, null).expect(401);
      expect((await decide('approve', {}, viewerUserId, 'viewer').expect(403)).body.code).toBe('VIEWER_WRITE_DENIED');
      await decide('reject', {}, foreignUserId, 'foreign-staff').expect(404);
      await decide('approve', {}, lawyerUserId, 'staff', 'bulunmayan-belge').expect(404);
      expect(await snapshot()).toEqual(before);
      await decide('approve').expect(201);
      const decided = await snapshot();
      expect(decided.audits).toHaveLength(1);
      await decide('reject', { clientRejectionReason: PUBLIC_REASON }).expect(409);
      await decide('approve').expect(409);
      expect(await snapshot()).toEqual(decided);
    });
  });

  describe('4b gerilemesi — hukuki saklama', () => {
    it('saklama altındaki bekleyen belge görüntülenir ama SİLİNMEZ; satır ve dosya yerinde kalır', async () => {
      await a.clientLegalHold.create({ data: {
        tenantId, clientId, scopeType: 'CLIENT', status: 'ACTIVE', reason: 'Sentetik saklama', placedByUserId: lawyerUserId, placedAt: new Date(),
      } });
      const before = await snapshot();
      const response = await view().buffer(true).parse(binary).expect(200);
      expect(Buffer.compare(response.body, bytes)).toBe(0);
      const denied = await http(app.getHttpServer()).delete(`/portal/documents/${documentId}`).set('x-test-principal', 'portal').expect(409);
      expect(denied.body.code).toBe('PORTAL_DOCUMENT_LEGAL_HOLD');
      expect(await snapshot()).toEqual(before);
      expect(fs.readFileSync(target).equals(bytes)).toBe(true);
      // Saklama kararı engellemez (mevcut 4b sözleşmesi); karar yine tek denetim kaydı yazar ve dosya yerinde kalır.
      await decide('approve').expect(201);
      const after = await snapshot();
      expect(after.audits.filter(row => row.entityType === 'PortalDocument')).toHaveLength(1);
      expect(after.files).toEqual(before.files);
    });
  });
});
