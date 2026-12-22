/**
 * F08 R03 PR-6 — FORM BAĞLANTISI DURUM DÜRÜSTLÜĞÜ (gerçek PostgreSQL, sentetik veri).
 *
 * Ölçülen kurallar (paket §3.14, kabul §7.12):
 *   - Dağıtıcı gönderimi atlarsa teslim kaydı "gönderildi" (SENT) YAZILMAZ; FAILED + sabit, veri
 *     taşımayan açıklama yazılır ve yanıt "failed" döner. Enum değeri eklenmez.
 *   - İşlem özeti süresi dolmuş ya da kullanım hakkı tükenmiş bağlantıyı "link_active" göstermez.
 *
 * Bildirim dağıtıcısı TAKLİTTİR: gerçek alıcıya e-posta gitmez.
 */
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ClientService } from '../client/client.service';
import { ClientIntakeLinkService, INTAKE_LINK_DELIVERY_NOT_SENT_ERROR } from './client-intake-link.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) {
  throw new Error('INTAKE_LINK_STATUS_HONESTY_TEST_DATABASE_REQUIRED');
}
const dbDescribe = url ? describe : describe.skip;

dbDescribe('F08 PR-6 form bağlantısı durum dürüstlüğü (gerçek PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaService;
  let tenantId: string;
  let clientId: string;
  let caseId: string;
  let actorId: string;
  let dispatch: jest.Mock;
  const oldBase = process.env.PUBLIC_INTAKE_BASE_URL;

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    process.env.PUBLIC_INTAKE_BASE_URL = 'https://intake.test.invalid';
  });
  afterAll(async () => {
    if (oldBase === undefined) delete process.env.PUBLIC_INTAKE_BASE_URL; else process.env.PUBLIC_INTAKE_BASE_URL = oldBase;
    await db.$disconnect();
  });
  beforeEach(async () => {
    tenantId = `f08p6-${randomUUID()}`;
    await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik F08P6' } });
    clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Muvekkil', email: 'muvekkil@test.invalid' } })).id;
    caseId = (await db.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: `${tenantId}-1` } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    actorId = (await db.user.create({ data: { tenantId, email: `${randomUUID()}@test.invalid`, name: 'Sentetik', surname: 'Aktor', role: 'USER' } })).id;
    const lawyer = await db.lawyer.create({ data: { tenantId, userId: actorId, name: 'Sentetik', surname: 'Avukat' } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    dispatch = jest.fn();
  });
  afterEach(async () => {
    await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  });

  const linkService = () =>
    new ClientIntakeLinkService(db, { dispatch } as any, { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Sentetik Buro' }) } as any, new AuditService(db));
  const send = (key: string) =>
    linkService().createAndDeliverForClientWorkspace(tenantId, clientId, caseId, actorId, key, { scope: ['ADDRESS'] as any });
  const deliveries = () => db.clientIntakeLinkDelivery.findMany({ where: { tenantId }, select: { status: true, lastError: true } });
  const snapshotStatus = async () => {
    const service = new ClientService(db, new AuditService(db), { isApproverEligible: jest.fn().mockResolvedValue(true) } as any);
    return (await service.getOperatingSnapshot(clientId, tenantId, actorId)).data.intake.status;
  };

  it('atlanan gönderim "gönderildi" yazılmaz: kayıt FAILED + sabit açıklama, yanıt failed', async () => {
    dispatch.mockResolvedValue({ status: 'skipped', reason: 'EXISTING_SENT' });
    const result: any = await send('anahtar-atlandi');
    expect(result.delivery.status).toBe('failed');
    expect(await deliveries()).toEqual([{ status: 'FAILED', lastError: INTAKE_LINK_DELIVERY_NOT_SENT_ERROR }]);
    expect(INTAKE_LINK_DELIVERY_NOT_SENT_ERROR).not.toMatch(/@|https?:/);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('OLUMLU / kesin başarısız: sent → SENT (açıklama yok); failed → FAILED', async () => {
    dispatch.mockResolvedValueOnce({ status: 'sent' });
    expect(((await send('anahtar-gitti')) as any).delivery.status).toBe('sent');
    dispatch.mockResolvedValueOnce({ status: 'failed', error: 'sentetik ret' });
    expect(((await send('anahtar-ret')) as any).delivery.status).toBe('failed');
    const rows = await deliveries();
    expect(rows.map(row => row.status).sort()).toEqual(['FAILED', 'SENT']);
    expect(rows.find(row => row.status === 'SENT')?.lastError).toBeNull();
  });

  it('işlem özeti: süresi dolmuş ya da hakkı tükenmiş ACTIVE bağlantı "link_active" DEĞİLDİR; canlı bağlantı öyledir', async () => {
    dispatch.mockResolvedValue({ status: 'sent' });
    const created: any = await send('anahtar-ozet');
    expect(await snapshotStatus()).toBe('link_active');

    await db.clientIntakeLink.update({ where: { id: created.link.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    expect(await snapshotStatus()).toBe('none');

    await db.clientIntakeLink.update({ where: { id: created.link.id }, data: { expiresAt: null, useCount: 1, maxUses: 1 } });
    expect(await snapshotStatus()).toBe('none');

    await db.clientIntakeLink.update({ where: { id: created.link.id }, data: { useCount: 0 } });
    expect(await snapshotStatus()).toBe('link_active');
  });
});
