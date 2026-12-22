/**
 * F08 R03 PR-7 (§3.16, §7.13) — vekâlet kaydı yarım kalmaz; okuma yanıtında iç dosya yolu yok.
 * Gerçek PostgreSQL; denetleyici gerçek servisle kurulur (HTTP katmanı bu testin konusu değildir).
 *
 * Ölçülen kusur (düzeltme öncesi):
 * - oluşturma: bulunamayan avukat kimliğinde 400 dönüyor ama avukatsız ACTIVE vekâlet satırı kalıyordu;
 * - güncelleme: aynı durumda alanlar güncellenmiş, MEVCUT bütün avukat bağları silinmiş kalıyordu;
 * - okuma yanıtları sunucudaki iç dosya yolunu (`filePath`) taşıyordu.
 *
 * Yetki eşikleri, nesne kapsamı, mükerrer bastırma ve Model A alanları değişmez. Veri sentetiktir.
 */
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { PoaController } from '../poa.controller';
import { PoaService } from '../poa.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F08 PR-7 POA atomic write acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

const INTERNAL_PATH = 'tenant-x/poa/sentetik-ic-yol.pdf';

dbDescribe('F08 PR-7 — vekâlet atomik yazım ve okuma yanıtı (gerçek PostgreSQL)', () => {
  jest.setTimeout(60_000);
  let db: PrismaService;
  let controller: PoaController;
  let service: PoaService;
  let tenant: string;
  let foreignTenant: string;
  let clientId: string;
  let adminId: string;
  let lawyerA: string;
  let lawyerB: string;
  let foreignLawyer: string;
  const storage = { assertContained: jest.fn((): string => { throw new Error('sentetik: depolama yok'); }) };

  const req = () => ({ user: { id: adminId, tenantId: tenant, role: 'ADMIN' } });
  const poaRows = () => db.clientPowerOfAttorney.findMany({ where: { tenantId: tenant }, include: { lawyers: { orderBy: { lawyerId: 'asc' } } }, orderBy: { createdAt: 'asc' } });
  const poaAudits = () => db.auditLog.count({ where: { tenantId: tenant } });

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
  });
  afterAll(async () => { await db?.$disconnect(); });

  beforeEach(async () => {
    storage.assertContained.mockClear();
    tenant = `f08p7-${randomUUID()}`;
    foreignTenant = `f08p7-diger-${randomUUID()}`;
    for (const id of [tenant, foreignTenant]) await db.tenant.create({ data: { id, slug: id, name: 'Sentetik F08 PR-7' } });
    clientId = (await db.client.create({ data: { tenantId: tenant, type: 'INDIVIDUAL', name: 'Sentetik Muvekkil', firstName: 'Sentetik', lastName: 'Muvekkil' } })).id;
    const caseId = (await db.case.create({ data: { tenantId: tenant, clientId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    adminId = (await db.user.create({ data: { tenantId: tenant, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Yonetici' } })).id;
    lawyerA = (await db.lawyer.create({ data: { tenantId: tenant, userId: adminId, name: 'Sentetik', surname: 'AvukatA', lawyerRank: 'PARTNER' } })).id;
    lawyerB = (await db.lawyer.create({ data: { tenantId: tenant, name: 'Sentetik', surname: 'AvukatB', lawyerRank: 'LAWYER' } })).id;
    foreignLawyer = (await db.lawyer.create({ data: { tenantId: foreignTenant, name: 'Sentetik', surname: 'DigerBuro', lawyerRank: 'LAWYER' } })).id;
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyerA } });
    const audit = new AuditService(db);
    service = new PoaService(db, audit, new OfficeApprovalService(db, audit), storage as any);
    controller = new PoaController(service);
  });
  afterEach(async () => { for (const id of [tenant, foreignTenant]) await db.tenant.delete({ where: { id } }); });

  const createBody = (lawyerIds: string[], extra: Record<string, unknown> = {}) =>
    ({ clientId, notaryName: 'Sentetik Noter', notaryCity: 'Sentetik', journalNo: '100', dateIssued: new Date('2026-03-02T00:00:00.000Z'), lawyerIds, ...extra }) as any;

  describe('oluşturma', () => {
    it.each([
      ['hiç var olmayan avukat kimliği', () => [lawyerA, 'olmayan-avukat']],
      ['başka büronun avukatı', () => [lawyerA, foreignLawyer]],
    ])('%s → 400; vekâlet satırı, avukat bağı ve denetim kaydı OLUŞMAZ', async (_label, ids) => {
      const audits = await poaAudits();
      await expect(controller.create(createBody(ids()), req())).rejects.toMatchObject({ status: 400 });
      expect(await poaRows()).toEqual([]);
      expect(await db.poaLawyer.count({ where: { tenantId: tenant } })).toBe(0);
      expect(await poaAudits()).toBe(audits);
    });

    it('OLUMLU: geçerli avukatlarla satır ve bağlar birlikte yazılır; yanıtta iç dosya yolu yok', async () => {
      const audits = await poaAudits();
      const created: any = await controller.create(createBody([lawyerA, lawyerB]), req());
      expect(await poaAudits()).toBe(audits + 1);
      expect(created).not.toHaveProperty('filePath');
      expect(created).toMatchObject({ clientId, status: 'ACTIVE', hasFile: false });
      expect(created.lawyers.map((link: any) => link.lawyerId).sort()).toEqual([lawyerA, lawyerB].sort());
      const [row] = await poaRows();
      expect(row.lawyers).toHaveLength(2);
      expect(row.lawyers.filter(link => link.isPrimary)).toHaveLength(1);
    });

    it('mükerrer bastırma sözleşmesi korunur: aynı noter + gün ikinci satır açmaz, yanıt yine yolsuzdur', async () => {
      const first: any = await controller.create(createBody([lawyerA]), req());
      await db.clientPowerOfAttorney.update({ where: { id: first.id }, data: { filePath: INTERNAL_PATH, fileSize: 2048, mimeType: 'application/pdf' } });
      const again: any = await controller.create(createBody([lawyerB, 'olmayan-avukat']), req());
      expect(again).toMatchObject({ id: first.id, _suppressedDuplicate: true, hasFile: true, fileSize: 2048 });
      expect(JSON.stringify(again)).not.toContain(INTERNAL_PATH);
      const rows = await poaRows();
      expect(rows).toHaveLength(1);
      // Bastırma dalındaki mevcut kural: geçersiz kimlik sessizce süzülür, geçerli eksik avukat eklenir.
      expect(rows[0].lawyers.map(link => link.lawyerId).sort()).toEqual([lawyerA, lawyerB].sort());
    });
  });

  describe('güncelleme', () => {
    async function seed() {
      const created: any = await controller.create(createBody([lawyerA, lawyerB], { scopeDescription: 'ilk kapsam' }), req());
      return created.id as string;
    }

    it.each([
      ['hiç var olmayan avukat kimliği', () => ['olmayan-avukat']],
      ['başka büronun avukatı', () => [lawyerB, foreignLawyer]],
    ])('%s → 400; vekâlet alanları ve MEVCUT avukat bağları değişmez', async (_label, ids) => {
      const id = await seed();
      const before = await poaRows();
      const audits = await poaAudits();
      await expect(controller.update(id, { scopeDescription: 'degismemeli', canWaive: true, lawyerIds: ids() } as any, req())).rejects.toMatchObject({ status: 400 });
      expect(await poaRows()).toEqual(before);
      expect(await poaAudits()).toBe(audits);
    });

    it('OLUMLU: alanlar ve avukat listesi birlikte değişir; yanıtta iç dosya yolu yok', async () => {
      const id = await seed();
      await db.clientPowerOfAttorney.update({ where: { id }, data: { filePath: INTERNAL_PATH } });
      const audits = await poaAudits();
      const updated: any = await controller.update(id, { scopeDescription: 'yeni kapsam', lawyerIds: [lawyerB] } as any, req());
      expect(await poaAudits()).toBe(audits + 1);
      expect(updated).toMatchObject({ id, scopeDescription: 'yeni kapsam', hasFile: true });
      expect(JSON.stringify(updated)).not.toContain(INTERNAL_PATH);
      const [row] = await poaRows();
      expect(row.lawyers.map(link => link.lawyerId)).toEqual([lawyerB]);
      expect(row.filePath).toBe(INTERNAL_PATH); // kaynak satır değişmedi; yalnız dış yanıt daraldı
    });

    it('eşzamanlı iki "avukat listesini değiştir" isteği birleşik liste ya da iki ana vekil bırakmaz', async () => {
      const id = await seed();
      const results = await Promise.allSettled([
        controller.update(id, { lawyerIds: [lawyerA] } as any, req()),
        controller.update(id, { lawyerIds: [lawyerB] } as any, req()),
      ]);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      const [row] = await poaRows();
      expect(row.lawyers).toHaveLength(1);
      expect(row.lawyers.filter(link => link.isPrimary)).toHaveLength(1);
    });

    it('avukat listesi verilmeyen güncelleme bağlara dokunmaz', async () => {
      const id = await seed();
      await controller.update(id, { canSettle: true } as any, req());
      const [row] = await poaRows();
      expect(row.canSettle).toBe(true);
      expect(row.lawyers).toHaveLength(2);
    });
  });

  describe('okuma yanıtları', () => {
    it('tek kayıt, liste, geçerlilik ve süre okumaları iç dosya yolunu taşımaz; iş alanları kalır', async () => {
      const validUntil = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
      const created: any = await controller.create(createBody([lawyerA], { isLimited: true, validUntil }), req());
      await db.clientPowerOfAttorney.update({ where: { id: created.id }, data: { filePath: INTERNAL_PATH, fileSize: 4096, mimeType: 'application/pdf' } });

      const one: any = await controller.findOne(created.id, req());
      const list: any = await controller.findByClient(clientId, req());
      const valid: any = await controller.checkValidPoa(clientId, lawyerA, req());
      const validMany: any = await controller.checkValidPoaForLawyers({ clientId, lawyerIds: [lawyerA] }, req());
      const expiring: any = await controller.getExpiringPoas('30', req());

      for (const response of [one, list, valid, validMany, expiring]) {
        expect(JSON.stringify(response)).not.toContain(INTERNAL_PATH);
        expect(JSON.stringify(response)).not.toContain('"filePath"');
      }
      expect(one).toMatchObject({ id: created.id, hasFile: true, fileSize: 4096, mimeType: 'application/pdf', notaryName: 'Sentetik Noter', isLimited: true });
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: created.id, hasFile: true });
      // Model A alanları ve geçerlilik sonucu değişmedi.
      expect(valid).toMatchObject({ isValid: true, scopeStatus: 'NOT_EVALUATED', poa: { id: created.id, hasFile: true } });
      expect(validMany).toMatchObject({ isValid: true, scopeStatus: 'NOT_EVALUATED', poa: { id: created.id, hasFile: true } });
      expect(expiring.map((row: any) => row.id)).toEqual([created.id]);
      expect(expiring[0].hasFile).toBe(true);
    });

    it('dosyası olmayan vekâlette hasFile=false; geçersiz sonuçta poa alanı yok', async () => {
      const created: any = await controller.create(createBody([lawyerA]), req());
      expect(await controller.findOne(created.id, req())).toMatchObject({ hasFile: false });
      const invalid: any = await controller.checkValidPoa(clientId, lawyerB, req());
      expect(invalid.isValid).toBe(false);
      expect(invalid.poa).toBeUndefined();
    });

    it('dosya indirme yolu iç yolu sunucu içinde okumaya devam eder (dış yanıt daralması indirmeyi bozmaz)', async () => {
      const created: any = await controller.create(createBody([lawyerA]), req());
      await db.clientPowerOfAttorney.update({ where: { id: created.id }, data: { filePath: INTERNAL_PATH } });
      await expect(service.getFile(created.id, tenant, adminId)).rejects.toMatchObject({ status: 404 }); // sentetik depolama yok
      expect(storage.assertContained).toHaveBeenCalledWith('POA_UPLOADS', INTERNAL_PATH, tenant);
    });
  });
});
