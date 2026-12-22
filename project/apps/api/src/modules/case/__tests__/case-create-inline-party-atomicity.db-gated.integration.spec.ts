/**
 * DAR ATOMİKLİK — GERÇEK GERİ ALMA KANITI (gerçek PostgreSQL, disposable/test DB).
 *
 * Birim testleri (`case-create-inline-party-atomicity.spec.ts`,
 * `common/__tests__/party-write-tx-participation.spec.ts`) YALNIZCA "hangi client ile yazıldığını"
 * kanıtlar. Bir yazmanın gerçekten GERİ ALINDIĞINI ancak veritabanı söyleyebilir; bu suite onu ölçer.
 *
 * Owner GO 2026-09-12 (madde 2): "Sonraki hata; yeni taraf, ofis, adres ve audit satırlarını
 * bırakmamalı; yeniden etkinleştirilmiş kaydı da önceki durumuna döndürmeli. Başarı yolu, mevcut
 * taraflar ve bağımsız create çağrıları korunmalı."
 *
 * HATA ENJEKSİYONU: `domainEventIngestService.appendInTransaction` (tx adım 8.5) fırlatılır. Bu,
 * TÜM taraf yazmalarından ve `case.create`'ten SONRA gelen GERÇEK bir transaction-içi hata
 * noktasıdır; yamadan ÖNCE bu hata dosyayı geri alır, taraf/ofis/adres/audit satırlarını bırakırdı.
 *
 * GÜVENLİK: yalnız `TEST_DATABASE_URL` ile koşar (`test-db-env` fail-closed; dev `hukuk_db` YASAK).
 * Her koşum kendi sentetik tenant'ında çalışır; gerçek müşteri verisine dokunulmaz.
 */

import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';

import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { LawyerService } from '../../lawyer/lawyer.service';
import { ClientService } from '../../client/client.service';
import { DebtorService } from '../../debtor/debtor.service';
import { CaseService } from '../case.service';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
const describeWithDatabase = TEST_DB_URL ? describe : describe.skip;

/** Taraf sayaçları — hata sonrası "hiçbiri kalmadı" iddiasının ölçüm birimi. */
async function partyCounts(prisma: PrismaClient, tenantId: string) {
  const [lawyers, offices, clients, contacts, addresses, debtors, cases, audits] = await Promise.all([
    prisma.lawyer.count({ where: { tenantId } }),
    prisma.office.count({ where: { tenantId } }),
    prisma.client.count({ where: { tenantId } }),
    prisma.clientContact.count({ where: { client: { tenantId } } }),
    prisma.clientAddress.count({ where: { client: { tenantId } } }),
    prisma.debtor.count({ where: { tenantId } }),
    prisma.case.count({ where: { tenantId } }),
    prisma.auditLog.count({ where: { tenantId } }),
  ]);
  return { lawyers, offices, clients, contacts, addresses, debtors, cases, audits };
}

describeWithDatabase('DAR ATOMİKLİK — gerçek DB üzerinde geri alma', () => {
  let prisma: PrismaService;
  let tenantId: string;
  let domainEventIngest: { appendInTransaction: jest.Mock };
  let caseService: CaseService;

  // `Case.sorumluPersonelId` boş bırakılırsa oluşturan kullanıcıya düşer (FK) → GERÇEK User gerekir.
  let actorId: string;

  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    tenantId = `atom-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: `Atomiklik ${tenantId}`, slug: tenantId } });
    const actor = await prisma.user.create({
      data: { tenantId, email: `${tenantId}@test.invalid`, name: 'Test', surname: 'Aktor', role: 'ADMIN' },
    });
    actorId = actor.id;

    const audit = new AuditService(prisma);
    const officeApproval = {
      isF01ActorAuthorized: jest.fn(async () => true),
      isApproverEligible: jest.fn(async () => true),
    } as any;
    const lawyerService = new LawyerService(prisma, audit, officeApproval);
    const clientService = new ClientService(prisma, audit, officeApproval);
    const debtorService = new DebtorService(prisma, audit, officeApproval);
    domainEventIngest = { appendInTransaction: jest.fn(async () => undefined) };
    const noop = {
      sendAutoRequestOnCaseCreate: jest.fn(async () => undefined),
      createOpeningExpenseSet: jest.fn(async () => null),
      sendExpenseEmail: jest.fn(async () => undefined),
    } as any;

    caseService = new CaseService(
      prisma,
      audit,
      noop,
      {} as any,
      noop,
      domainEventIngest as any,
      {} as any,
      clientService,
      lawyerService,
      debtorService,
    );
    (caseService as any).officeApproval = new OfficeApprovalService(prisma, audit);
  });

  afterEach(async () => {
    // Sentetik tenant'ı ve altındaki her şeyi temizle (gerçek veriye dokunulmaz).
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.caseClient.deleteMany({ where: { case: { tenantId } } });
    await prisma.caseLawyer.deleteMany({ where: { case: { tenantId } } });
    await prisma.taskHistoryEvent.deleteMany({ where: { tenantId } });
    await prisma.caseStaff.deleteMany({ where: { case: { tenantId } } });
    await prisma.staffMember.deleteMany({ where: { tenantId } });
    await prisma.case.deleteMany({ where: { tenantId } });
    await prisma.clientContact.deleteMany({ where: { client: { tenantId } } });
    await prisma.clientAddress.deleteMany({ where: { client: { tenantId } } });
    await prisma.client.deleteMany({ where: { tenantId } });
    await prisma.debtor.deleteMany({ where: { tenantId } });
    await prisma.lawyer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.office.deleteMany({ where: { tenantId } });
    await prisma.task.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  });

  const inlineDto = (fileNumber: string) => ({
    fileNumber,
    type: 'GENERAL_EXECUTION',
    lawyers: [{ name: 'Ada', surname: 'Lovelace', barNumber: `BR-${fileNumber}` }],
    creditors: [
      {
        type: 'INDIVIDUAL',
        name: 'Ahmet Yılmaz',
        phone: '5550001122',
        address: 'Kadıköy / İstanbul',
      },
    ],
  });

  const makeLawyer = (isDefaultForNewCases = false) => prisma.lawyer.create({
    data: { tenantId, name: 'Hedef', surname: 'Sentetik', lawyerRank: 'PARTNER', isDefaultForNewCases },
  });
  const makeCase = () => prisma.case.create({
    data: { tenantId, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION' },
  });
  const freeze = (entityType: 'LAWYER' | 'STAFF', entityId: string) => prisma.auditLog.create({ data: {
    tenantId, entityType, entityId, action: 'OFFICE_ACCESS_FROZEN', decisionResult: 'SUCCESS',
    actorType: 'USER', userId: actorId, metadata: { subjectId: null, tokenVersion: null },
  } });

  it.each([true, false])('F04: dondurulmuş avukatın açık seçimi dosya açılışını durdurur (varsayılan %s)', async isDefault => {
    const lawyer = await makeLawyer(isDefault);
    await freeze('LAWYER', lawyer.id);
    const before = await partyCounts(prisma, tenantId);
    const dto = { ...inlineDto(randomUUID()), lawyers: [{ id: lawyer.id }] };
    await expect(caseService.create(tenantId, dto as any, actorId, 'ADMIN'))
      .rejects.toMatchObject({ status: 409, response: { code: 'OFFBOARDING_IN_PROGRESS' } });
    expect(await partyCounts(prisma, tenantId)).toEqual(before);
  });

  it.each([true, false])('F04: açıkça seçilen dondurulmuş personel üyelik edinemez (varsayılan %s)', async isDefault => {
    const person = await prisma.staffMember.create({
      data: { tenantId, firstName: 'Hedef', lastName: 'Sentetik', staffType: 'DIGER', isDefaultForNewCases: isDefault },
    });
    await freeze('STAFF', person.id);
    const before = await partyCounts(prisma, tenantId);
    const dto = { ...inlineDto(randomUUID()), staff: [{ staffMemberId: person.id }] };
    await expect(caseService.create(tenantId, dto as any, actorId, 'ADMIN'))
      .rejects.toMatchObject({ status: 409, response: { code: 'OFFBOARDING_IN_PROGRESS' } });
    expect(await partyCounts(prisma, tenantId)).toEqual(before);
  });

  it('F04: otomatik ekleme dondurulmuş avukat ve personeli atlar, diğer varsayılanlar atanır', async () => {
    const makeStaff = () => prisma.staffMember.create({ data: {
      tenantId, firstName: 'Hedef', lastName: 'Sentetik', staffType: 'DIGER', isDefaultForNewCases: true,
    } });
    const frozenLawyer = await makeLawyer(true), eligibleLawyer = await makeLawyer(true);
    const frozenStaff = await makeStaff(), eligibleStaff = await makeStaff();
    await freeze('LAWYER', frozenLawyer.id);
    await freeze('STAFF', frozenStaff.id);
    const dto = { ...inlineDto(randomUUID()), lawyers: [] };
    const created = await caseService.create(tenantId, dto as any, actorId, 'ADMIN');
    const where = { caseId: created.id };
    expect(await prisma.caseLawyer.findMany({ where, select: { lawyerId: true, isResponsible: true } }))
      .toEqual([{ lawyerId: eligibleLawyer.id, isResponsible: true }]);
    expect(await prisma.caseStaff.findMany({ where, select: { staffMemberId: true } }))
      .toEqual([{ staffMemberId: eligibleStaff.id }]);
  });

  it.each(['LAWYER', 'STAFF'] as const)('F04: devirdeki %s kartı ekip üyeliği edinemez', async kind => {
    const { id: caseId } = await makeCase();
    const card = kind === 'LAWYER' ? await makeLawyer() : await prisma.staffMember.create({
      data: { tenantId, firstName: 'Hedef', lastName: 'Sentetik', staffType: 'DIGER' },
    });
    await freeze(kind, card.id);
    const add = kind === 'LAWYER'
      ? caseService.addCaseLawyer(tenantId, caseId, { lawyerId: card.id }, actorId)
      : caseService.addCaseStaff(tenantId, caseId, { staffMemberId: card.id }, actorId);
    await expect(add).rejects.toMatchObject({ status: 409, response: { code: 'OFFBOARDING_IN_PROGRESS' } });
    expect(await prisma.caseLawyer.count({ where: { caseId } })).toBe(0);
    expect(await prisma.caseStaff.count({ where: { caseId } })).toBe(0);
  });

  // İkinci bağlantının gerçekten ilgili satırı beklediğini gözle. Süreye dayalı yarış yok.
  async function race(
    change: (tx: Prisma.TransactionClient) => Promise<unknown>, write: () => Promise<unknown>,
  ) {
    let pending!: Promise<unknown>;
    await prisma.$transaction(async tx => {
      await change(tx);
      let done = false;
      pending = write().finally(() => { done = true; });
      pending.catch(() => undefined);
      const until = Date.now() + 5000;
      while (!done && Date.now() < until) {
        const [other] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
            AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
        if (other.waiting) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Yazma işlemi hedef kilidini beklemedi.');
    }, { timeout: 10000 });
    return pending;
  }

  it('F04: sorumlu seçilmeyen açılış aktör kartını beklerken hesap kapanırsa taraf ve ekip yazılmaz', async () => {
    const actor = await prisma.lawyer.create({
      data: { tenantId, userId: actorId, name: 'Test', surname: 'Aktor', lawyerRank: 'PARTNER' },
    });
    const before = await partyCounts(prisma, tenantId);
    await expect(race(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND "id" = ${actor.id} FOR UPDATE`;
        await tx.user.update({ where: { id: actorId }, data: { isActive: false } });
      },
      () => caseService.create(tenantId, inlineDto(randomUUID()) as any, actorId, 'ADMIN'),
    )).rejects.toMatchObject({ status: 403 });
    expect(await partyCounts(prisma, tenantId)).toEqual(before);
    expect(await prisma.caseLawyer.count({ where: { case: { tenantId } } })).toBe(0);
    expect(await prisma.caseStaff.count({ where: { case: { tenantId } } })).toBe(0);
    expect(domainEventIngest.appendInTransaction).not.toHaveBeenCalled();
  });

  it('F04: avukat eklerken eşzamanlı pasifleştirme önce tamamlanırsa yeni sorumlu yazılmaz', async () => {
    const { id: caseId } = await makeCase();
    const { id } = await makeLawyer();
    await expect(race(
      tx => tx.lawyer.update({ where: { id }, data: { isActive: false } }),
      () => caseService.addCaseLawyer(tenantId, caseId, { lawyerId: id }, actorId),
    )).rejects.toMatchObject({ status: 400 });
    expect(await prisma.caseLawyer.count({ where: { caseId } })).toBe(0);
  });

  it('F04: kilit alınırken yeni varsayılan olan avukat açılışa sessizce eklenmez', async () => {
    const selected = await makeLawyer();
    const late = await makeLawyer();
    const before = await partyCounts(prisma, tenantId);
    const dto = { ...inlineDto(randomUUID()), lawyers: [{ id: selected.id }] };
    await expect(race(
      async tx => {
        // SELECT ... FOR SHARE seçili avukatta bekler. Sorgunun başlangıcında ikinci kart henüz varsayılan değildir.
        await tx.lawyer.update({ where: { id: selected.id }, data: { name: 'Seçili' } });
        await tx.lawyer.update({ where: { id: late.id }, data: { isDefaultForNewCases: true } });
      },
      () => caseService.create(tenantId, dto as any, actorId, 'ADMIN'),
    )).rejects.toMatchObject({ status: 409 });
    expect(await partyCounts(prisma, tenantId)).toEqual(before);
    expect(await prisma.caseLawyer.count({ where: { lawyerId: late.id } })).toBe(0);
  });

  it('F04: devir sırasında sorumlu olan avukatın rolü eski PATCH isteğiyle bozulamaz', async () => {
    const { id: caseId } = await makeCase();
    const { id: lawyerId } = await makeLawyer();
    const { id } = await prisma.caseLawyer.create({ data: { caseId, lawyerId, role: 'ASSIGNED', isResponsible: false } });
    await expect(race(
      tx => tx.caseLawyer.update({ where: { id }, data: { role: 'RESPONSIBLE', isResponsible: true } }),
      () => caseService.updateCaseLawyer(tenantId, caseId, id, { role: 'ASSISTANT' }, actorId),
    )).rejects.toMatchObject({ status: 409 });
    expect(await prisma.caseLawyer.findUniqueOrThrow({ where: { id } }))
      .toMatchObject({ isResponsible: true, role: 'RESPONSIBLE' });
    expect(await prisma.auditLog.count({ where: { tenantId, entityId: id } })).toBe(0);
  });

  it('SONRAKİ HATA: yeni avukat / ofis / müvekkil / iletişim / adres / audit satırlarının HİÇBİRİ kalmaz', async () => {
    const before = await partyCounts(prisma, tenantId);
    domainEventIngest.appendInTransaction.mockRejectedValueOnce(new Error('DOMAIN_EVENT_PATLADI'));

    await expect(
      caseService.create(tenantId, inlineDto('ATOM/1') as any, actorId, 'ADMIN'),
    ).rejects.toThrow('DOMAIN_EVENT_PATLADI');

    const after = await partyCounts(prisma, tenantId);
    expect(after).toEqual(before);
    // En kritik üçü ayrıca tek tek: sahipsiz ofis, sahipsiz müvekkil, audit artığı YOK.
    expect(after.offices).toBe(0);
    expect(after.clients).toBe(0);
    expect(after.lawyers).toBe(0);
    expect(after.audits).toBe(0);
    expect(after.cases).toBe(0);
  });

  it('F04: yetkili ön kontrolde yalnız ad benzerliği 409 verir, hiçbir taraf yazılmaz', async () => {
    const office = await prisma.office.create({ data: { tenantId, name: 'Büro' } });
    const pasif = await prisma.lawyer.create({
      data: { tenantId, officeId: office.id, name: 'Ada', surname: 'Lovelace', isActive: false },
    });
    const before = await partyCounts(prisma, tenantId);

    await expect(
      caseService.create(tenantId, inlineDto('ATOM/2') as any, actorId, 'ADMIN'),
    ).rejects.toMatchObject({ status: 409, response: { code: 'LAWYER_IDENTITY_REVIEW' } });

    const sonra = await prisma.lawyer.findUniqueOrThrow({ where: { id: pasif.id } });
    expect(sonra.isActive).toBe(false); // B3: reaktivasyon HİÇ yapılmadı
    expect(await prisma.auditLog.count({ where: { tenantId, action: 'LAWYER_REACTIVATE' } })).toBe(0);
    expect(await partyCounts(prisma, tenantId)).toEqual(before);
  });

  it('BAŞARI YOLU: taraflar, dosya ve audit satırları KALICI olur (+ süre ölçümü)', async () => {
    const basla = Date.now();
    const created: any = await caseService.create(tenantId, inlineDto('ATOM/3') as any, actorId, 'ADMIN');
    const sureMs = Date.now() - basla;

    expect(created?.id).toBeTruthy();
    const after = await partyCounts(prisma, tenantId);
    expect(after.cases).toBe(1);
    expect(after.lawyers).toBe(1);
    expect(after.clients).toBe(1);
    expect(after.offices).toBe(1); // ofis, avukatla AYNI transaction'da oluştu
    expect(after.audits).toBeGreaterThan(0);

    // Süre sınırı gerekçesi (owner: "timeout artışını doğruluk çözümü sayma") — ölçülen gerçek süre
    // seçilen 20 sn sınırının çok altında; sınır yalnız meşru işin kesilmemesi içindir.
    expect(sureMs).toBeLessThan(20_000);
    // eslint-disable-next-line no-console
    console.log(`[ATOMIKLIK] başarılı dosya oluşturma süresi: ${sureMs} ms (tx timeout sınırı 20000 ms)`);
  });

  it('BAĞIMSIZ create çağrıları KORUNUR: LawyerService.create (txCtx YOK) kendi transaction\'ında kalıcı yazar', async () => {
    const audit = new AuditService(prisma);
    const lawyerService = new LawyerService(prisma, audit, {
      isF01ActorAuthorized: jest.fn(async () => true),
    } as any);

    const created: any = await lawyerService.create(tenantId, { name: 'Grace', surname: 'Hopper' });

    expect(created?.id).toBeTruthy();
    expect(await prisma.lawyer.count({ where: { tenantId, isActive: true } })).toBe(1);
    expect(await prisma.office.count({ where: { tenantId } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { tenantId, action: 'LAWYER_CREATE' } })).toBe(1);
  });
});
