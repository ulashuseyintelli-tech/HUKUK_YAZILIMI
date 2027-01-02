// F09 R03 K11 — bilinçli düzenek güncellemesi: belge kararı artık müvekkil / dosya kapsamı ister. Karar verenler bu yüzden
// uydurma kimlik ('reviewer', 'synthetic-reviewer') değil, dosyada görevli gerçek avukatlardır; başka büro kullanıcısı da
// gerçek kayıttır. Ölçülen davranış (tek kazanan, telafi, bildirim, geri alma) ve ret kodları DEĞİŞMEDİ.
// Existing identity fixtures replace these guards below; avoid their unrelated process-global timers.
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { PortalService } from '../portal.service';
import { PortalController } from '../portal.controller';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PortalAuthGuard } from '../portal-auth.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { ClientLegalHoldService } from '../../client/client-legal-hold.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Portal document acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Portal document review/delete — single winner and normal-error compensation', () => {
  let a: PrismaService;
  let b: PrismaService;
  let root: string;
  let bucket: string;
  let tenantId: string;
  let clientId: string;
  let documentId: string;
  let target: string;
  let caseId: string;
  let holdActorId: string;
  let secondActorId: string;
  let foreignTenantId: string;
  let foreignActorId: string;
  let portalAccountId: string | undefined;
  let app: INestApplication;
  const originalRoot = process.env.HUKUK_DATA_ROOT;
  const bytes = Buffer.from('synthetic portal document, no production data');
  // F09 R03 K11: dosyasız müvekkilde "kim okur" sorusu gerçek portal yetkilisi yüklemine sorulur.
  const service = (db = a) => new PortalService(db, {} as any, new AuditService(db), new OfficeApprovalService(db, new AuditService(db)), {} as any, {} as any);
  const holdService = (db = a) => new ClientLegalHoldService(db, new AuditService(db), {} as any);
  const placeHold = (db = a) => holdService(db).placeHold({ tenantId, clientId, scopeType: 'CLIENT', reason: 'Synthetic preservation', actor: { userId: holdActorId, role: 'ADMIN', tenantId } as any });
  const rawHold = (data: any = {}) => a.clientLegalHold.create({ data: { tenantId, clientId, scopeType: 'CLIENT', status: 'ACTIVE', reason: 'Synthetic preservation', placedByUserId: holdActorId, placedAt: new Date(), ...data } });

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } }); b = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([a.$connect(), b.$connect()]);
    // Identity fixtures replace crypto/login transports only. Existing controller route guards remain declared.
    const identity = { canActivate(context: any) {
      const req = context.switchToHttp().getRequest(); const principal = req.headers['x-test-principal'];
      if (principal === 'portal' || principal === 'foreign') req.portalUser = { id: portalAccountId, clientId, tenantId: principal === 'portal' ? tenantId : 'foreign-tenant' };
      else if (principal === 'staff-read' || principal === 'viewer-read') req.user = {
        tenantId, id: req.headers['x-test-reader-id'] ?? holdActorId, role: principal === 'viewer-read' ? 'VIEWER' : 'ADMIN',
      };
      else if (principal === 'staff' || principal === 'viewer' || principal === 'foreign-staff') req.user = {
        tenantId: principal === 'foreign-staff' ? foreignTenantId : tenantId,
        id: principal === 'foreign-staff' ? foreignActorId : holdActorId, role: principal === 'viewer' ? 'VIEWER' : 'ADMIN',
      };
      else throw new UnauthorizedException(); return true;
    } };
    const commands = {
      deleteDocument: (...args: Parameters<PortalService['deleteDocument']>) => service().deleteDocument(...args),
      reviewDocument: (...args: Parameters<PortalService['reviewDocument']>) => service().reviewDocument(...args),
      getNotifications: (...args: Parameters<PortalService['getNotifications']>) => service().getNotifications(...args),
      getMessages: (...args: Parameters<PortalService['getMessages']>) => service().getMessages(...args),
      getClientMessages: (...args: Parameters<PortalService['getClientMessages']>) => service().getClientMessages(...args),
      markMessagesAsRead: (...args: Parameters<PortalService['markMessagesAsRead']>) => service().markMessagesAsRead(...args),
      markClientMessageAsRead: (...args: Parameters<PortalService['markClientMessageAsRead']>) => service().markClientMessageAsRead(...args),
      // F09 R03 PR-7: sayaç uçları da gerçek servise devredilir (okundu → sayaç sıfırlanır kanıtı HTTP'den ölçülür).
      getUnreadMessageCount: (...args: Parameters<PortalService['getUnreadMessageCount']>) => service().getUnreadMessageCount(...args),
      getClientsWithMessages: (...args: Parameters<PortalService['getClientsWithMessages']>) => service().getClientsWithMessages(...args),
    };
    const module = await Test.createTestingModule({ controllers: [PortalController], providers: [
      { provide: PortalService, useValue: commands }, { provide: ClientFinancialDisclosurePortalService, useValue: {} },
    ] }).overrideGuard(PortalAuthGuard).useValue(identity).overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication(); await app.init(); await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    portalAccountId = undefined;
    tenantId = `portal-doc-test-${randomUUID()}`; clientId = `client-${randomUUID()}`;
    await a.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Synthetic portal document' } });
    await a.client.create({ data: { id: clientId, tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Document' } });
    caseId = (await a.case.create({ data: { tenantId, clientId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    await a.caseClient.create({ data: { caseId, clientId } });
    holdActorId = (await a.user.create({ data: { tenantId, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Synthetic', surname: 'Hold actor' } })).id;
    const lawyer = await a.lawyer.create({ data: { tenantId, userId: holdActorId, name: 'Synthetic', surname: 'Hold lawyer' } });
    await a.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    secondActorId = (await a.user.create({ data: { tenantId, role: 'USER', email: `${randomUUID()}@example.test`, name: 'Synthetic', surname: 'Second reviewer' } })).id;
    const second = await a.lawyer.create({ data: { tenantId, userId: secondActorId, name: 'Synthetic', surname: 'Second lawyer' } });
    await a.caseLawyer.create({ data: { caseId, lawyerId: second.id } });
    foreignTenantId = `portal-doc-foreign-test-${randomUUID()}`;
    await a.tenant.create({ data: { id: foreignTenantId, slug: foreignTenantId, name: 'Synthetic foreign office' } });
    foreignActorId = (await a.user.create({ data: { tenantId: foreignTenantId, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Synthetic', surname: 'Foreign' } })).id;
    root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'codex-portal-doc-')));
    process.env.HUKUK_DATA_ROOT = root;
    bucket = join(root, 'portal-documents', tenantId); fs.mkdirSync(bucket, { recursive: true });
    target = join(bucket, 'synthetic.pdf'); fs.writeFileSync(target, bytes);
    documentId = (await a.portalDocument.create({ data: { tenantId, clientId, type: 'DIGER', title: 'Synthetic', fileName: 'synthetic.pdf', filePath: target, fileSize: bytes.length, mimeType: 'application/pdf' } })).id;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await a.portalMessage.deleteMany({ where: { tenantId } });
    await a.portalNotification.deleteMany({ where: { clientId } }); await a.portalDocument.deleteMany({ where: { tenantId } });
    await a.auditLog.deleteMany({ where: { tenantId } }); await a.clientLegalHold.deleteMany({ where: { tenantId } });
    await a.caseLawyer.deleteMany({ where: { caseId } }); await a.caseClient.deleteMany({ where: { caseId } });
    await a.case.deleteMany({ where: { tenantId } }); await a.lawyer.deleteMany({ where: { tenantId } }); await a.user.deleteMany({ where: { tenantId } });
    await a.client.deleteMany({ where: { tenantId } }); await a.tenant.delete({ where: { id: tenantId } });
    await a.user.deleteMany({ where: { tenantId: foreignTenantId } }); await a.tenant.delete({ where: { id: foreignTenantId } });
    // Exact own files and now-empty directories only; no recursive physical deletion.
    for (const name of fs.readdirSync(bucket)) { const p = join(bucket, name); if (fs.lstatSync(p).isFile()) fs.unlinkSync(p); else if (fs.lstatSync(p).isDirectory()) fs.rmdirSync(p); }
    fs.rmdirSync(bucket); fs.rmdirSync(join(root, 'portal-documents')); fs.rmdirSync(root);
    if (originalRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = originalRoot;
  });
  afterAll(async () => { await app?.close(); await Promise.all([a.$disconnect(), b.$disconnect()]); });
  async function snapshot() {
    return {
      documents: await a.portalDocument.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      notifications: await a.portalNotification.findMany({ where: { clientId }, orderBy: { id: 'asc' } }),
      holds: await a.clientLegalHold.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      files: fs.readdirSync(bucket).sort().map(name => ({ name, bytes: fs.lstatSync(join(bucket, name)).isFile() ? fs.readFileSync(join(bucket, name)).toString('hex') : 'directory' })),
    };
  }
  function failAfterWrite(model: 'portalDocument' | 'portalNotification' | 'auditLog', action: 'delete' | 'create') {
    return new Proxy(a, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => target.$transaction(tx => fn(new Proxy(tx, { get(inner, name) {
        const delegate = (inner as any)[name];
        if (name !== model) return typeof delegate === 'function' ? delegate.bind(inner) : delegate;
        return new Proxy(delegate, { get(obj, op) {
          const method = obj[op]; if (op !== action) return typeof method === 'function' ? method.bind(obj) : method;
          return async (...args: any[]) => { await method.apply(obj, args); throw new Error('injected-db-failure'); };
        } });
      } })), options);
      const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
    } }) as PrismaService;
  }

  it.each(['CLIENT', 'CASE', 'RECORD_FAMILY'] as const)('4b %s ACTIVE and RELEASE_REQUESTED hold preserves every record and file', async scopeType => {
    await a.portalDocument.update({ where: { id: documentId }, data: { caseId } });
    const hold = await rawHold({ scopeType, caseId: scopeType === 'CASE' ? caseId : null, recordFamily: scopeType === 'RECORD_FAMILY' ? 'PortalDocument' : null });
    for (const status of ['ACTIVE', 'RELEASE_REQUESTED'] as const) {
      await a.clientLegalHold.update({ where: { id: hold.id }, data: { status } });
      const before = await snapshot();
      await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toMatchObject({ status: 409, response: { code: 'PORTAL_DOCUMENT_LEGAL_HOLD' } });
      expect(await snapshot()).toEqual(before);
    }
  });

  it.each(['CLIENT', 'CASE', 'RECORD_FAMILY'] as const)('4b unrelated %s scope does not manufacture a hold on this document', async scopeType => {
    const other = await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Other', lastName: 'Synthetic' } });
    await rawHold({ clientId: other.id, scopeType, caseId: scopeType === 'CASE' ? 'other-case' : null, recordFamily: scopeType === 'RECORD_FAMILY' ? 'ClientStatement' : null });
    await service().deleteDocument(documentId, clientId, tenantId);
    expect(await a.portalDocument.count({ where: { id: documentId } })).toBe(0); expect(fs.existsSync(target)).toBe(false);
  });

  it('4b preserves existing tenant-wide record-family matching rather than silently narrowing it to a Client', async () => {
    const other = await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Other', lastName: 'Synthetic' } });
    await rawHold({ clientId: other.id, scopeType: 'RECORD_FAMILY', recordFamily: 'PortalDocument' });
    const before = await snapshot(); await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toMatchObject({ status: 409 }); expect(await snapshot()).toEqual(before);
  });

  it('4b RELEASED hold does not block the existing authorized PENDING deletion', async () => {
    await rawHold({ status: 'RELEASED' }); await service().deleteDocument(documentId, clientId, tenantId);
    expect(fs.existsSync(target)).toBe(false); expect(await a.portalDocument.count({ where: { id: documentId } })).toBe(0);
  });

  it('4b hold keeps independent review available without deleting the file', async () => {
    await rawHold(); await service().reviewDocument(documentId, tenantId, holdActorId, true);
    expect((await a.portalDocument.findUniqueOrThrow({ where: { id: documentId } })).status).toBe('APPROVED'); expect(fs.readFileSync(target)).toEqual(bytes);
  });

  function interceptTransactions(db: PrismaService, hook: (tx: any, fn: any, phase: number) => Promise<any>) {
    let phase = 0;
    return new Proxy(db, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => target.$transaction(tx => hook(tx, fn, ++phase), options);
      const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
    } }) as PrismaService;
  }
  async function waitForBlocked(pid: () => number | undefined) {
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      if (pid()) { const rows = await a.$queryRaw<Array<{ blocked: boolean }>>`SELECT cardinality(pg_blocking_pids(${pid()}::int)) > 0 AS blocked`; if (rows[0].blocked) return; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Expected exact PostgreSQL backend to reach the advisory-lock gate');
  }

  it('4b hold writer wins first: real waiting deleter reaches gate and rejects before any file change', async () => {
    let held!: () => void, release!: () => void, pid: number | undefined;
    const ready = new Promise<void>(r => { held = r; }), proceed = new Promise<void>(r => { release = r; });
    const writer = interceptTransactions(a, async (tx, fn) => { const result = await fn(tx); held(); await proceed; return result; });
    const waiting = interceptTransactions(b, async (tx, fn) => { pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid); return fn(tx); });
    const one = placeHold(writer); await ready;
    const two = service(waiting).deleteDocument(documentId, clientId, tenantId); const denied = expect(two).rejects.toMatchObject({ status: 409 });
    try { await waitForBlocked(() => pid); expect(fs.readFileSync(target)).toEqual(bytes); } finally { release(); }
    await one; await denied; expect(fs.readFileSync(target)).toEqual(bytes); expect(await a.portalDocument.count({ where: { id: documentId } })).toBe(1);
  });

  it('4b hold committed in the DB-delete/unlink gap restores exact row and file instead of unlinking', async () => {
    const before = await snapshot(); let staged!: () => void, release!: () => void, phase = 0;
    const ready = new Promise<void>(r => { staged = r; }), proceed = new Promise<void>(r => { release = r; });
    const db = new Proxy(a, { get(target, key) {
      if (key === '$transaction') return async (fn: any, options: any) => { if (++phase === 2) { staged(); await proceed; } return target.$transaction(fn, options); };
      const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
    } }) as PrismaService;
    const deletion = service(db).deleteDocument(documentId, clientId, tenantId); const denied = expect(deletion).rejects.toMatchObject({ status: 409 });
    await ready;
    try { expect(await a.portalDocument.count({ where: { id: documentId } })).toBe(0); await placeHold(b); } finally { release(); }
    await denied; const after = await snapshot(); expect(after.documents).toEqual(before.documents); expect(after.files).toEqual(before.files); expect(after.holds).toHaveLength(1); expect(after.audits).toHaveLength(1);
  });

  it('4b final unlink wins first: real hold writer waits until physical removal completes', async () => {
    let unlinked!: () => void, release!: () => void, pid: number | undefined;
    const ready = new Promise<void>(r => { unlinked = r; }), proceed = new Promise<void>(r => { release = r; });
    const deleting = interceptTransactions(a, async (tx, fn, phase) => { const value = await fn(tx); if (phase === 2) { unlinked(); await proceed; } return value; });
    const writer = interceptTransactions(b, async (tx, fn) => { pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid); return fn(tx); });
    const one = service(deleting).deleteDocument(documentId, clientId, tenantId); await ready;
    const two = placeHold(writer);
    try { await waitForBlocked(() => pid); expect(fs.existsSync(target)).toBe(false); } finally { release(); }
    await one; await two; expect(await a.portalDocument.count({ where: { id: documentId } })).toBe(0); expect(await a.clientLegalHold.count({ where: { tenantId } })).toBe(1);
  });

  it('4b a gate-only rollback after successful unlink reports the already completed deletion truthfully', async () => {
    const db = interceptTransactions(a, async (tx, fn, phase) => { const value = await fn(tx); if (phase === 2) throw new Error('injected-gate-close-after-unlink'); return value; });
    await expect(service(db).deleteDocument(documentId, clientId, tenantId)).resolves.toMatchObject({ success: true });
    expect(fs.existsSync(target)).toBe(false); expect(await a.portalDocument.count({ where: { id: documentId } })).toBe(0);
  });

  it('4b a different tenant record-family hold does not affect this document', async () => {
    const foreign = `portal-doc-foreign-test-${randomUUID()}`;
    await a.tenant.create({ data: { id: foreign, slug: foreign, name: 'Synthetic foreign hold' } });
    const client = await a.client.create({ data: { tenantId: foreign, type: 'INDIVIDUAL', firstName: 'Foreign', lastName: 'Synthetic' } });
    try {
      await rawHold({ tenantId: foreign, clientId: client.id, scopeType: 'RECORD_FAMILY', recordFamily: 'PortalDocument' });
      await service().deleteDocument(documentId, clientId, tenantId); expect(fs.existsSync(target)).toBe(false);
    } finally { await a.clientLegalHold.deleteMany({ where: { tenantId: foreign } }); await a.client.delete({ where: { id: client.id } }); await a.tenant.delete({ where: { id: foreign } }); }
  });

  it('4b real release workflow keeps pending release blocking until a different authorized checker approves', async () => {
    const hold = await placeHold();
    await holdService().requestRelease({ tenantId, holdId: hold.id, releaseReason: 'Synthetic reviewed', actor: { userId: holdActorId, role: 'ADMIN', tenantId } as any });
    await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toMatchObject({ status: 409 });
    await expect(holdService().approveRelease({ tenantId, holdId: hold.id, actor: { userId: holdActorId, role: 'ADMIN', tenantId } as any })).rejects.toMatchObject({ status: 403 });
    const checker = await a.user.create({ data: { tenantId, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Synthetic', surname: 'Checker' } });
    const lawyer = await a.lawyer.create({ data: { tenantId, userId: checker.id, name: 'Synthetic', surname: 'Checker' } });
    await a.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    await proveTestIdentities(a, tenantId, [holdActorId, checker.id]); // R06 / S34: saklamayı iki kanıtlı kişi kaldırır
    await holdService().approveRelease({ tenantId, holdId: hold.id, actor: { userId: checker.id, role: 'ADMIN', tenantId } as any });
    await service().deleteDocument(documentId, clientId, tenantId); expect(fs.existsSync(target)).toBe(false);
    expect(await a.auditLog.count({ where: { tenantId, entityType: 'CLIENT_LEGAL_HOLD' } })).toBe(3);
  });

  it.each([1, 2])('4b unreadable hold state at deletion phase %s fails closed and preserves exact metadata/content', async failedPhase => {
    const before = await snapshot();
    const db = interceptTransactions(a, async (tx, fn, phase) => fn(phase !== failedPhase ? tx : new Proxy(tx, { get(target, key) {
      if (key === 'clientLegalHold') return { findFirst: async () => { throw new Error('injected-hold-read'); } };
      const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
    } })));
    await expect(service(db).deleteDocument(documentId, clientId, tenantId)).rejects.toThrow('injected-hold-read'); expect(await snapshot()).toEqual(before);
  });

  it('4b HTTP hold rejection exposes only a safe reason and preserves document and file', async () => {
    await rawHold({ reason: 'internal strategy not for portal' }); const before = await snapshot();
    const response = await http(app.getHttpServer()).delete(`/portal/documents/${documentId}`).set('x-test-principal', 'portal').expect(409);
    expect(response.body.code).toBe('PORTAL_DOCUMENT_LEGAL_HOLD'); expect(JSON.stringify(response.body)).not.toContain('internal strategy'); expect(JSON.stringify(response.body)).not.toContain(target); expect(await snapshot()).toEqual(before);
  });

  it('review/review has exactly one winner and one matching notification', async () => {
    const r = await Promise.allSettled([service(a).reviewDocument(documentId, tenantId, holdActorId, true), service(b).reviewDocument(documentId, tenantId, secondActorId, false)]);
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    const s = await snapshot(); expect(s.documents).toHaveLength(1); expect(s.notifications).toHaveLength(1);
    expect(s.notifications[0].title).toBe(s.documents[0].status === 'APPROVED' ? 'Belgeniz Onaylandı' : 'Belgeniz Reddedildi');
    expect(fs.readFileSync(target)).toEqual(bytes);
  });

  it.each(['review', 'delete'] as const)('%s wins its lock first; the waiting opposing command cannot overwrite it', async first => {
    const winning = service(a); const waiting = service(b);
    let held!: () => void; let release!: () => void;
    const locked = new Promise<void>(r => { held = r; }); const proceed = new Promise<void>(r => { release = r; });
    const lock = (winning as any).lockDocument.bind(winning);
    jest.spyOn(winning as any, 'lockDocument').mockImplementation(async (...args) => { await lock(...args); held(); await proceed; });
    const one = first === 'review' ? winning.reviewDocument(documentId, tenantId, holdActorId, true) : winning.deleteDocument(documentId, clientId, tenantId);
    await locked;
    const two = first === 'review' ? waiting.deleteDocument(documentId, clientId, tenantId) : waiting.reviewDocument(documentId, tenantId, holdActorId, true);
    const denied = expect(two).rejects.toMatchObject({ status: first === 'review' ? 409 : 404 }); release(); await one; await denied;
    const s = await snapshot(); expect(s.documents).toHaveLength(first === 'review' ? 1 : 0); expect(s.notifications).toHaveLength(first === 'review' ? 1 : 0);
    expect(fs.existsSync(target)).toBe(first === 'review');
  });

  it('a failure after the real notification insert rolls back the review and notification together', async () => {
    const before = await snapshot();
    const s = service(); const create = s.createNotification.bind(s);
    jest.spyOn(s, 'createNotification').mockImplementation(async (...args) => { await create(...args); throw new Error('injected-db-failure'); });
    await expect(s.reviewDocument(documentId, tenantId, holdActorId, true)).rejects.toThrow('injected-db-failure');
    expect(await snapshot()).toEqual(before);
  });

  it('a failure after the real DB delete restores the staged original file and leaves all rows unchanged', async () => {
    const before = await snapshot();
    await expect(service(failAfterWrite('portalDocument', 'delete')).deleteDocument(documentId, clientId, tenantId)).rejects.toThrow('injected-db-failure');
    expect(await snapshot()).toEqual(before);
  });

  it('final unlink failure restores the exact DB row and original file without a false success', async () => {
    const before = await snapshot(); const unlink = fs.unlinkSync;
    jest.spyOn(fs, 'unlinkSync').mockImplementation((p: any) => { if (String(p).includes('.pending-delete-')) throw new Error('injected-unlink'); return unlink(p); });
    await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toThrow('injected-unlink');
    expect(await snapshot()).toEqual(before);
  });

  it('rename failure leaves the row and original file unchanged', async () => {
    const before = await snapshot();
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('injected-rename'); });
    await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toThrow('injected-rename');
    expect(await snapshot()).toEqual(before);
  });

  it('out-of-bucket path rejects before DB deletion or file mutation', async () => {
    await a.portalDocument.update({ where: { id: documentId }, data: { filePath: join(root, 'outside.pdf') } });
    const before = await snapshot(); await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toThrow(); expect(await snapshot()).toEqual(before);
  });

  it.each(['tenant', 'client'])('wrong %s cannot delete or inspect the stored path', async scope => {
    const before = await snapshot();
    await expect(service().deleteDocument(documentId, scope === 'client' ? 'other-client' : clientId, scope === 'tenant' ? 'other-tenant' : tenantId)).rejects.toMatchObject({ status: 404 });
    expect(await snapshot()).toEqual(before);
  });

  it('already reviewed document remains undeletable and cannot receive a second review/notification', async () => {
    await service().reviewDocument(documentId, tenantId, holdActorId, false); const before = await snapshot();
    await expect(service().deleteDocument(documentId, clientId, tenantId)).rejects.toMatchObject({ status: 409 });
    await expect(service().reviewDocument(documentId, tenantId, secondActorId, true)).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual(before);
  });

  it('a corrupted document recipient cannot create a notification outside the authenticated tenant', async () => {
    await a.portalDocument.update({ where: { id: documentId }, data: { clientId: 'not-a-client-in-this-tenant' } });
    const before = await snapshot();
    await expect(service().reviewDocument(documentId, tenantId, holdActorId, true)).rejects.toMatchObject({ status: 404 });
    expect(await snapshot()).toEqual(before);
    expect(await a.portalNotification.count({ where: { clientId: 'not-a-client-in-this-tenant' } })).toBe(0);
  });

  it('controller delegates tenant-scoped compensated deletion and never exposes the internal file path', async () => {
    const controller = new PortalController(service(), {} as any);
    expect(await controller.deleteDocument(documentId, { portalUser: { clientId, tenantId } })).toEqual({ success: true });
    expect((await snapshot()).documents).toHaveLength(0); expect(fs.existsSync(target)).toBe(false);
  });

  it('HTTP delete rejects missing/foreign identity, then returns only success after real file and DB removal', async () => {
    const before = await snapshot();
    await http(app.getHttpServer()).delete(`/portal/documents/${documentId}`).expect(401);
    await http(app.getHttpServer()).delete(`/portal/documents/${documentId}`).set('x-test-principal', 'foreign').expect(404);
    expect(await snapshot()).toEqual(before);
    const response = await http(app.getHttpServer()).delete(`/portal/documents/${documentId}`).set('x-test-principal', 'portal').expect(200);
    expect(response.body).toEqual({ success: true }); expect((await snapshot()).documents).toHaveLength(0); expect(fs.existsSync(target)).toBe(false);
  });

  it('HTTP review has one terminal decision and notification; delete cannot remove the reviewed document', async () => {
    const route = `/portal/admin/documents/${documentId}`;
    await http(app.getHttpServer()).post(`${route}/approve`).set('x-test-principal', 'staff').send({ note: 'synthetic' }).expect(201);
    const before = await snapshot();
    await http(app.getHttpServer()).post(`${route}/reject`).set('x-test-principal', 'staff').send({}).expect(409);
    await http(app.getHttpServer()).delete(`/portal/documents/${documentId}`).set('x-test-principal', 'portal').expect(409);
    expect(await snapshot()).toEqual(before); expect(before.notifications).toHaveLength(1);
  });

  it('4c real HTTP rejection keeps the internal note and presents only the separate public reason', async () => {
    const response = await http(app.getHttpServer()).post(`/portal/admin/documents/${documentId}/reject`).set('x-test-principal', 'staff')
      .send({ note: 'INTERNAL-CASE-STRATEGY-ONLY', clientRejectionReason: '  İmza sayfası eksik.  ' }).expect(201);
    expect(response.body).toEqual({ success: true });
    const state = await snapshot();
    expect(state.documents[0]).toMatchObject({ status: 'REJECTED', reviewedBy: holdActorId, reviewNote: 'INTERNAL-CASE-STRATEGY-ONLY' });
    expect(state.documents[0].reviewedAt).toBeInstanceOf(Date);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({ clientId, clientRejectionReason: 'İmza sayfası eksik.' });
    expect(state.notifications[0].message).not.toContain('INTERNAL-CASE-STRATEGY-ONLY');
    const portal = await http(app.getHttpServer()).get('/portal/notifications').set('x-test-principal', 'portal').expect(200);
    expect(portal.body[0].message).toBe('Belgeniz reddedildi. Sebep: İmza sayfası eksik.');
    expect(Object.keys(portal.body[0]).sort()).toEqual(['id', 'type', 'title', 'message', 'linkUrl', 'isRead', 'createdAt'].sort());
    expect(JSON.stringify(portal.body)).not.toContain('INTERNAL-CASE-STRATEGY-ONLY');
    expect(fs.readFileSync(target)).toEqual(bytes);
  });

  it('4c legacy note-only HTTP caller gets a safe explanation without changing its internal note', async () => {
    await http(app.getHttpServer()).post(`/portal/admin/documents/${documentId}/reject`).set('x-test-principal', 'staff')
      .send({ note: 'LEGACY-INTERNAL-REASON' }).expect(201);
    const state = await snapshot();
    expect(state.documents[0].reviewNote).toBe('LEGACY-INTERNAL-REASON');
    expect(state.notifications[0].clientRejectionReason).toBeNull();
    expect(state.notifications[0].message).toContain('Ayrıntı için büronuzla iletişime geçiniz.');
    expect(state.notifications[0].message).not.toContain('LEGACY-INTERNAL-REASON');
  });

  it('4c historical raw notification body is omitted by HTTP reading and remains unchanged in storage', async () => {
    const old = await a.portalNotification.create({ data: { clientId, type: 'BELGE', title: 'Belgeniz Reddedildi', message: 'HISTORICAL-PRIVATE-STRATEGY' } });
    const before = await snapshot();
    const portal = await http(app.getHttpServer()).get('/portal/notifications').set('x-test-principal', 'portal').expect(200);
    expect(portal.body[0].message).toContain('Ayrıntı için büronuzla iletişime geçiniz.');
    expect(JSON.stringify(portal.body)).not.toContain('HISTORICAL-PRIVATE-STRATEGY');
    expect(await snapshot()).toEqual(before);
    expect((await a.portalNotification.findUniqueOrThrow({ where: { id: old.id } })).message).toBe('HISTORICAL-PRIVATE-STRATEGY');
    expect(await service().getNotifications('different-client')).toEqual([]);
  });

  it('4c HTTP cannot expose or invent a decision from an unclassified historical document notice', async () => {
    await a.portalNotification.create({ data: { clientId, type: 'BELGE', title: 'OLD-PRIVATE-TITLE', message: 'UNKNOWN-PRIVATE-BODY' } });
    const before = await snapshot();
    const response = await http(app.getHttpServer()).get('/portal/notifications').set('x-test-principal', 'portal').expect(200);
    expect(response.body[0]).toMatchObject({ title: 'Belge Bildirimi', message: 'Belge incelemesiyle ilgili bilgi için büronuzla iletişime geçiniz.' });
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE');
    expect(await snapshot()).toEqual(before);
  });

  it.each([null, 1, [], {}, '', '   ', 'x'.repeat(501)])('4c invalid HTTP public reason %p has zero row, audit and file side effects', async reason => {
    const before = await snapshot();
    await http(app.getHttpServer()).post(`/portal/admin/documents/${documentId}/reject`).set('x-test-principal', 'staff')
      .send({ note: 'PRIVATE', clientRejectionReason: reason }).expect(400);
    expect(await snapshot()).toEqual(before);
  });

  it('4c missing identity, VIEWER and foreign tenant cannot reject or create a notification', async () => {
    const before = await snapshot(); const route = `/portal/admin/documents/${documentId}/reject`;
    const body = { note: 'PRIVATE', clientRejectionReason: 'İmza sayfası eksik.' };
    await http(app.getHttpServer()).post(route).send(body).expect(401);
    await http(app.getHttpServer()).post(route).set('x-test-principal', 'viewer').send(body).expect(403);
    await http(app.getHttpServer()).post(route).set('x-test-principal', 'foreign-staff').send(body).expect(404);
    expect(await snapshot()).toEqual(before);
  });

  it('4c failure after notification insert rolls back the public reason, internal review and notification together', async () => {
    const before = await snapshot();
    await expect(service(failAfterWrite('portalNotification', 'create')).reviewDocument(documentId, tenantId, holdActorId, false, 'PRIVATE', 'İmza sayfası eksik.')).rejects.toThrow('injected-db-failure');
    expect(await snapshot()).toEqual(before);
  });

  it('4c competing rejection reasons have one winner whose public and internal records stay paired', async () => {
    const result = await Promise.allSettled([
      service(a).reviewDocument(documentId, tenantId, holdActorId, false, 'PRIVATE-A', 'Eksik sayfa.'),
      service(b).reviewDocument(documentId, tenantId, secondActorId, false, 'PRIVATE-B', 'Okunamayan belge.'),
    ]);
    expect(result.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(result.filter(x => x.status === 'rejected')).toHaveLength(1);
    const state = await snapshot(); expect(state.notifications).toHaveLength(1);
    const winner = state.documents[0].reviewedBy;
    expect([holdActorId, secondActorId]).toContain(winner);
    expect(state.documents[0].reviewNote).toBe(winner === holdActorId ? 'PRIVATE-A' : 'PRIVATE-B');
    expect(state.notifications[0].clientRejectionReason).toBe(winner === holdActorId ? 'Eksik sayfa.' : 'Okunamayan belge.');
    expect(state.notifications[0].message).not.toContain('PRIVATE');
  });

  it('4c exact additive migration preserves a pre-column notification and leaves its new reason null', async () => {
    const schema = `portal_4c_migration_test_${randomUUID().replace(/-/g, '')}`;
    const sql = fs.readFileSync(join(__dirname, '../../../../prisma/migrations/20261107133000_portal_document_client_rejection_reason/migration.sql'), 'utf8');
    expect(sql.replace(/--[^\n]*/g, '').trim()).toBe('ALTER TABLE "PortalNotification" ADD COLUMN "clientRejectionReason" TEXT;');
    await expect(a.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}", public`);
      await tx.$executeRawUnsafe('CREATE TABLE "PortalNotification" (LIKE public."PortalNotification" INCLUDING ALL)');
      await tx.$executeRawUnsafe('ALTER TABLE "PortalNotification" DROP COLUMN "clientRejectionReason"');
      await tx.$executeRaw`INSERT INTO "PortalNotification" ("id", "clientId", "type", "title", "message", "isRead", "createdAt") VALUES ('legacy-4c', ${clientId}, 'BELGE', 'Belgeniz Reddedildi', 'PRESERVED-LEGACY-INTERNAL', false, '2026-01-01'::timestamp)`;
      const before = await tx.$queryRawUnsafe<any[]>('SELECT legacy.* FROM "PortalNotification" AS legacy');
      await tx.$executeRawUnsafe(sql);
      const after = await tx.$queryRawUnsafe<any[]>('SELECT upgraded.* FROM "PortalNotification" AS upgraded');
      expect(after[0].clientRejectionReason).toBeNull();
      const { clientRejectionReason, ...oldColumns } = after[0];
      expect(oldColumns).toEqual(before[0]);
      throw new Error('migration-fixture-rollback');
    })).rejects.toThrow('migration-fixture-rollback');
    expect(await a.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM pg_namespace WHERE nspname = ${schema}`).toEqual([{ count: 0n }]);
  });

  describe('4d — explicit recipient open', () => {
    let incoming: string;
    let unopened: string;
    let outgoing: string;
    beforeEach(async () => {
      portalAccountId = (await a.clientPortalUser.create({ data: { clientId, email: `${randomUUID()}@example.test`, passwordHash: 'synthetic-no-login' } })).id;
      const create = (senderType: string) => a.portalMessage.create({ data: { clientId, tenantId, caseId, senderType, senderId: senderType === 'CLIENT' ? clientId : holdActorId, senderName: 'Synthetic', content: 'PRIVATE-MESSAGE-4D' } });
      incoming = (await create('OFFICE')).id;
      unopened = (await create('OFFICE')).id;
      outgoing = (await create('CLIENT')).id;
    });
    const state = async () => ({
      messages: await a.portalMessage.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    });
    const portal = (id: unknown = incoming) => http(app.getHttpServer()).post('/portal/messages/mark-read').set('x-test-principal', 'portal').send({ messageId: id });
    const staff = (id = outgoing, parent = clientId, reader = holdActorId, principal = 'staff-read') => http(app.getHttpServer()).post(`/portal/admin/messages/${parent}/${id}/read`).set('x-test-principal', principal).set('x-test-reader-id', reader).send({});

    it('4d portal and staff GET lists leave every message and audit unchanged', async () => {
      const before = await state();
      await http(app.getHttpServer()).get('/portal/messages').set('x-test-principal', 'portal').expect(200);
      await http(app.getHttpServer()).get(`/portal/admin/messages/${clientId}`).set('x-test-principal', 'staff-read').expect(200);
      expect(await state()).toEqual(before);
    });
    it.each([undefined, null, '', ' ', 42, ['id'], { id: 'id' }])('4d invalid/empty legacy bulk input %p changes nothing', async id => {
      const before = await state();
      await http(app.getHttpServer()).post('/portal/messages/mark-read').set('x-test-principal', 'portal').send({ messageId: id }).expect(400);
      expect(await state()).toEqual(before);
    });
    it('4d portal open acknowledges only the identified incoming message and records the account without content', async () => {
      await portal().expect(201);
      const current = await state();
      expect(current.messages.filter(m => m.isRead).map(m => m.id)).toEqual([incoming]);
      expect(current.audits).toHaveLength(1);
      expect(current.audits[0]).toMatchObject({ action: 'READ', entityType: 'PortalMessage', entityId: incoming, actorType: 'EXTERNAL', metadata: { readerType: 'CLIENT', portalUserId: portalAccountId } });
      expect(JSON.stringify(current.audits)).not.toContain('PRIVATE-MESSAGE-4D');
      expect(current.messages.find(m => m.id === unopened)?.readAt).toBeNull();
    });
    it('4d replay preserves the first timestamp and creates no second audit', async () => {
      await portal().expect(201); const first = await state(); await portal().expect(201); expect(await state()).toEqual(first);
    });
    it('4d existing historical first-read timestamps remain unchanged', async () => {
      await a.portalMessage.update({ where: { id: incoming }, data: { isRead: true, readAt: new Date('2000-01-01') } });
      const before = await state(); await portal().expect(201); expect(await state()).toEqual(before);
    });
    it('4d portal cannot mark its own sent message', async () => {
      const before = await state(); await portal(outgoing).expect(404); expect(await state()).toEqual(before);
    });
    it('4d wrong client and tenant cannot acknowledge a message', async () => {
      const other = await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Other', lastName: 'Synthetic' } });
      const foreign = await a.portalMessage.create({ data: { clientId: other.id, tenantId, senderType: 'OFFICE', senderId: holdActorId, senderName: 'Synthetic', content: 'OTHER' } });
      const before = await state(); await portal(foreign.id).expect(404);
      await http(app.getHttpServer()).post('/portal/messages/mark-read').set('x-test-principal', 'foreign').send({ messageId: incoming }).expect(404);
      expect(await state()).toEqual(before);
    });
    it.each(['disabled', 'missing'] as const)('4d %s portal account is denied before any write', async kind => {
      if (kind === 'disabled') await a.clientPortalUser.update({ where: { id: portalAccountId }, data: { isActive: false } });
      else portalAccountId = 'missing-portal-account';
      const before = await state(); await portal().expect(403); expect(await state()).toEqual(before);
    });
    it('4d staff open records the actual authorized recipient actor', async () => {
      await staff().expect(201); const current = await state();
      expect(current.messages.filter(m => m.isRead).map(m => m.id)).toEqual([outgoing]);
      expect(current.audits).toHaveLength(1); expect(current.audits[0]).toMatchObject({ userId: holdActorId, actorType: 'USER', entityId: outgoing, action: 'READ' });
    });
    it('4d office cannot mark its own sent message or a wrong parent', async () => {
      const before = await state(); await staff(incoming).expect(404); await staff(outgoing, 'wrong-parent').expect(404); expect(await state()).toEqual(before);
    });
    it('4d VIEWER and absent actor are denied without writes', async () => {
      const before = await state(); await staff(outgoing, clientId, holdActorId, 'viewer-read').expect(403); await staff(outgoing, clientId, 'missing-user').expect(403); expect(await state()).toEqual(before);
    });
    it('4d unrelated ADMIN has no shortcut', async () => {
      const actor = await a.user.create({ data: { tenantId, role: 'ADMIN', name: 'Unrelated', surname: 'Synthetic', email: `${randomUUID()}@example.test` } });
      const before = await state(); await staff(outgoing, clientId, actor.id).expect(404); expect(await state()).toEqual(before);
    });
    it.each(['profile', 'account'] as const)('4d inactive staff %s cannot acknowledge', async kind => {
      if (kind === 'profile') await a.lawyer.updateMany({ where: { userId: holdActorId }, data: { isActive: false } });
      else await a.user.update({ where: { id: holdActorId }, data: { isActive: false } });
      const before = await state(); await staff().expect(kind === 'profile' ? 404 : 403); expect(await state()).toEqual(before);
    });
    it('4d message-specific case scope cannot fall back to another related case', async () => {
      await a.portalMessage.update({ where: { id: outgoing }, data: { caseId: 'unrelated-case' } });
      const before = await state(); await staff().expect(404); expect(await state()).toEqual(before);
    });
    it('4d an audit insert failure rolls back the read flag and timestamp', async () => {
      const before = await state();
      await expect(service(failAfterWrite('auditLog', 'create')).markMessagesAsRead(clientId, tenantId, incoming, portalAccountId)).rejects.toThrow('injected-db-failure');
      expect(await state()).toEqual(before);
    });
    it('4d concurrent opens commit exactly one first-read audit', async () => {
      await Promise.all([service(a).markMessagesAsRead(clientId, tenantId, incoming, portalAccountId), service(b).markMessagesAsRead(clientId, tenantId, incoming, portalAccountId)]);
      const current = await state(); expect(current.audits).toHaveLength(1); expect(current.messages.filter(m => m.isRead).map(m => m.id)).toEqual([incoming]);
    });
    it('4d anonymous callers cannot record an open', async () => {
      const before = await state(); await http(app.getHttpServer()).post('/portal/messages/mark-read').send({ messageId: incoming }).expect(401); expect(await state()).toEqual(before);
    });
    it('4d missing or ORM-shaped service context cannot widen the recipient filter', async () => {
      const before = await state();
      for (const [client, tenant] of [[undefined, tenantId], [{ not: 'other' }, tenantId], [clientId, { not: 'other' }]]) {
        await expect(service().markMessagesAsRead(client as any, tenant as any, incoming, portalAccountId)).rejects.toMatchObject({ status: 403 });
      }
      expect(await state()).toEqual(before);
    });
  });

  // F09 R03 PR-7 (tercih 12, paket §7 madde 10): mesaj listeleri EN YENİ kayıtları döndürür; eski mesajlar
  // `before` (mesaj kimliği) ile sayfalanır. Yanıt biçimi (müvekkil: dizi, büro: { client, messages }) ve sayfa içi
  // artan sıra değişmez. Okundu yalnız alıcının o mesajı açmasıdır (4d) — listeleme hiçbir şey yazmaz.
  describe('PR-7 — en yeni sayfa ve sayfalama', () => {
    const PAGE = 50;
    const CLIENT_KEYS = ['content', 'createdAt', 'id', 'isRead', 'senderName', 'senderType'];
    const base = Date.parse('2026-03-01T08:00:00.000Z');
    let prefix: string;
    beforeEach(async () => {
      prefix = `pr7-${randomUUID()}`;
      portalAccountId = (await a.clientPortalUser.create({ data: { clientId, email: `${randomUUID()}@example.test`, passwordHash: 'synthetic-no-login' } })).id;
      await a.client.update({ where: { id: clientId }, data: { hasPortalAccess: true } });
    });
    afterEach(async () => { await a.clientPortalUser.deleteMany({ where: { clientId } }); });
    /** Eski → yeni sıralı sentetik yazışma. Yalnız `unread` sıralarındaki mesajlar okunmamış kurulur. */
    async function seed(senders: string[], opts: { unread?: number[]; tie?: [number, number] } = {}) {
      const rows = senders.map((senderType, i) => {
        const read = !(opts.unread ?? []).includes(i);
        const at = opts.tie && i === opts.tie[1] ? opts.tie[0] : i;
        return {
          id: `${prefix}-${String(i).padStart(3, '0')}`, clientId, tenantId, caseId, senderType,
          senderId: senderType === 'CLIENT' ? clientId : holdActorId, senderName: 'Synthetic', content: `PR7-SENTETIK-${i}`,
          isRead: read, readAt: read ? new Date(base) : null, createdAt: new Date(base + at * 1000),
        };
      });
      await a.portalMessage.createMany({ data: rows });
      return rows.map(row => row.id);
    }
    const alternating = (count: number, last: 'CLIENT' | 'OFFICE') => Array.from({ length: count }, (_, i) =>
      i === count - 1 ? last : i % 2 ? 'OFFICE' : 'CLIENT');
    const state = async () => ({
      messages: await a.portalMessage.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    });
    const portalList = (query = '', principal = 'portal') => http(app.getHttpServer()).get(`/portal/messages${query}`).set('x-test-principal', principal);
    const staffList = (query = '', principal = 'staff-read', parent = clientId) => http(app.getHttpServer()).get(`/portal/admin/messages/${parent}${query}`).set('x-test-principal', principal);
    const ids = (rows: any[]) => rows.map(row => row.id);

    it('PR-7 51 mesaj: müvekkil listesi en yeni 50 kaydı artan sırada verir; en eski mesaj ilk sayfada yoktur', async () => {
      const all = await seed(alternating(51, 'OFFICE'), { unread: [50] });
      const res = await portalList().expect(200);
      expect(ids(res.body)).toEqual(all.slice(1));
      expect(res.body[PAGE - 1]).toMatchObject({ id: all[50], senderType: 'OFFICE', isRead: false, content: 'PR7-SENTETIK-50' });
      for (const row of res.body) expect(Object.keys(row).sort()).toEqual(CLIENT_KEYS);
    });

    it('PR-7 51 mesaj: büro listesi en yeni 50 kaydı artan sırada verir; yanıt biçimi { client, messages } kalır', async () => {
      const all = await seed(alternating(51, 'CLIENT'), { unread: [50] });
      const res = await staffList().expect(200);
      expect(Object.keys(res.body).sort()).toEqual(['client', 'messages']);
      // Düzenekteki sentetik müvekkilin görünen adı boştur; ölçülen sözleşme yalnız iki alanın (id + displayName) dönmesidir.
      expect(res.body.client).toEqual({ id: clientId, displayName: null });
      expect(ids(res.body.messages)).toEqual(all.slice(1));
      expect(res.body.messages[PAGE - 1]).toMatchObject({ id: all[50], senderType: 'CLIENT', isRead: false });
      for (const row of res.body.messages) expect(Object.keys(row).sort()).toEqual(CLIENT_KEYS);
    });

    it('PR-7 before: iki uçta eski sayfa okunur; sayfaların birleşimi yazışmayı eksiksiz ve yinelemesiz verir', async () => {
      const all = await seed(alternating(120, 'OFFICE'));
      for (const read of [
        async (query: string) => (await portalList(query).expect(200)).body,
        async (query: string) => (await staffList(query).expect(200)).body.messages,
      ]) {
        const first = await read('');
        const second = await read(`?before=${encodeURIComponent(first[0].id)}`);
        const third = await read(`?before=${encodeURIComponent(second[0].id)}`);
        expect(first).toHaveLength(PAGE); expect(second).toHaveLength(PAGE); expect(third).toHaveLength(20);
        expect([...ids(third), ...ids(second), ...ids(first)]).toEqual(all);
        expect(await read(`?before=${encodeURIComponent(third[0].id)}`)).toEqual([]);
        for (const row of second) expect(Object.keys(row).sort()).toEqual(CLIENT_KEYS);
      }
    });

    it('PR-7 sayfa sınırındaki eş zaman damgalı iki mesaj ne kaybolur ne yinelenir', async () => {
      const all = await seed(alternating(52, 'OFFICE'), { tie: [1, 2] });
      const first = (await portalList().expect(200)).body;
      const second = (await portalList(`?before=${first[0].id}`).expect(200)).body;
      expect(ids(first)).toEqual(all.slice(2));
      expect(ids(second)).toEqual(all.slice(0, 2));
      expect(new Date(first[0].createdAt).getTime()).toBe(new Date(second[1].createdAt).getTime());
      const staffFirst = (await staffList().expect(200)).body.messages;
      expect(ids((await staffList(`?before=${staffFirst[0].id}`).expect(200)).body.messages)).toEqual(all.slice(0, 2));
    });

    it('PR-7 §7/10 müvekkil: 51. (en yeni) büro mesajı listede görünür, açılınca okundu olur, sayaç sıfırlanır', async () => {
      const all = await seed(alternating(51, 'OFFICE'), { unread: [50] });
      expect((await http(app.getHttpServer()).get('/portal/messages/unread-count').set('x-test-principal', 'portal').expect(200)).body).toEqual({ count: 1 });
      const listed = (await portalList().expect(200)).body;
      const newest = listed[listed.length - 1];
      expect(newest).toMatchObject({ id: all[50], isRead: false });
      await http(app.getHttpServer()).post('/portal/messages/mark-read').set('x-test-principal', 'portal').send({ messageId: newest.id }).expect(201);
      expect((await http(app.getHttpServer()).get('/portal/messages/unread-count').set('x-test-principal', 'portal').expect(200)).body).toEqual({ count: 0 });
      const after = (await portalList().expect(200)).body;
      expect(after[after.length - 1]).toMatchObject({ id: all[50], isRead: true });
      const current = await state();
      expect(current.audits).toHaveLength(1);
      expect(current.audits[0]).toMatchObject({ action: 'READ', entityType: 'PortalMessage', entityId: all[50], actorType: 'EXTERNAL' });
    });

    it('PR-7 §7/10 büro: 51. (en yeni) müvekkil mesajı listede görünür, açılınca okundu olur, sayaç sıfırlanır', async () => {
      const all = await seed(alternating(51, 'CLIENT'), { unread: [50] });
      const counter = async () => (await http(app.getHttpServer()).get('/portal/admin/messages/clients').set('x-test-principal', 'staff-read').expect(200))
        .body.find((row: any) => row.id === clientId)?.unreadCount;
      expect(await counter()).toBe(1);
      const listed = (await staffList().expect(200)).body.messages;
      const newest = listed[listed.length - 1];
      expect(newest).toMatchObject({ id: all[50], isRead: false });
      await http(app.getHttpServer()).post(`/portal/admin/messages/${clientId}/${newest.id}/read`).set('x-test-principal', 'staff-read').set('x-test-reader-id', holdActorId).send({}).expect(201);
      expect(await counter()).toBe(0);
      const after = (await staffList().expect(200)).body.messages;
      expect(after[after.length - 1]).toMatchObject({ id: all[50], isRead: true });
      const current = await state();
      expect(current.audits).toHaveLength(1);
      expect(current.audits[0]).toMatchObject({ action: 'READ', entityId: all[50], userId: holdActorId, actorType: 'USER' });
    });

    it('PR-7 4d korunur: en yeniyi açmak sayfa dışındaki eski okunmamış mesajı okundu yapmaz (toplu okundu yok)', async () => {
      const all = await seed(alternating(51, 'OFFICE'), { unread: [1, 50] });
      await http(app.getHttpServer()).post('/portal/messages/mark-read').set('x-test-principal', 'portal').send({ messageId: all[50] }).expect(201);
      expect((await http(app.getHttpServer()).get('/portal/messages/unread-count').set('x-test-principal', 'portal').expect(200)).body).toEqual({ count: 1 });
      expect((await state()).messages.filter(m => !m.isRead).map(m => m.id)).toEqual([all[1]]);
    });

    it('PR-7 listeleme (ilk sayfa ve before sayfası) hiçbir mesajı ya da denetim kaydını değiştirmez', async () => {
      const all = await seed(alternating(60, 'OFFICE'), { unread: [3, 58, 59] });
      const before = await state();
      await portalList().expect(200); await portalList(`?before=${all[10]}`).expect(200);
      await staffList().expect(200); await staffList(`?before=${all[10]}`).expect(200);
      expect(await state()).toEqual(before);
    });

    it('PR-7 before başka müvekkilin ya da başka kiracının mesajıysa 404 döner; veri sızmaz', async () => {
      const all = await seed(alternating(51, 'OFFICE'));
      const other = await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Other', lastName: 'Synthetic' } });
      const sibling = await a.portalMessage.create({ data: { clientId: other.id, tenantId, senderType: 'OFFICE', senderId: holdActorId, senderName: 'Synthetic', content: 'PR7-BASKA-MUVEKKIL', createdAt: new Date(base + 999_000) } });
      const before = await state();
      for (const res of [
        await portalList(`?before=${sibling.id}`).expect(404),
        await staffList(`?before=${sibling.id}`).expect(404),
        await portalList(`?before=${all[10]}`, 'foreign').expect(404),
        await portalList(`?before=${prefix}-yok`).expect(404),
        await staffList(`?before=${all[10]}`, 'foreign-staff').expect(404),
        await staffList(`?before=${all[10]}`, 'staff-read', other.id).expect(404),
      ]) expect(JSON.stringify(res.body)).not.toContain('PR7-');
      // Başka kiracının kimliğiyle ilk sayfa bugünkü gibi boş döner (kiracı süzgeci).
      expect((await portalList('', 'foreign').expect(200)).body).toEqual([]);
      expect(await state()).toEqual(before);
    });

    it.each([
      ['boş', '?before='], ['yalnız boşluk', '?before=%20%09'], ['201 karakter', `?before=${'x'.repeat(201)}`],
      ['yinelenen parametre', '?before=a&before=b'], ['nesne biçimli', '?before[not]=x'],
    ])('PR-7 geçersiz before (%s) iki uçta 400 döner; veri dönmez', async (_label, query) => {
      await seed(alternating(3, 'OFFICE'));
      for (const res of [await portalList(query).expect(400), await staffList(query).expect(400)]) {
        expect(JSON.stringify(res.body)).not.toContain('PR7-');
      }
    });

    it('PR-7 kimliksiz çağrı iki uçta da 401 döner (before ile de)', async () => {
      const all = await seed(alternating(3, 'OFFICE'));
      await http(app.getHttpServer()).get(`/portal/messages?before=${all[2]}`).expect(401);
      await http(app.getHttpServer()).get(`/portal/admin/messages/${clientId}?before=${all[2]}`).expect(401);
    });

    it('PR-7 istemci limit belirleyemez: ?limit / ?take sayfa boyunu değiştirmez', async () => {
      await seed(alternating(51, 'OFFICE'));
      expect((await portalList('?limit=500&take=500').expect(200)).body).toHaveLength(PAGE);
      expect((await staffList('?limit=500&take=500').expect(200)).body.messages).toHaveLength(PAGE);
    });
  });
});
