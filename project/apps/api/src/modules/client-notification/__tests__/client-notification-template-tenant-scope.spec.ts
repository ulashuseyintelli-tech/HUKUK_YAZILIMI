import { NotFoundException } from '@nestjs/common';
import { ClientNotificationService } from '../client-notification.service';

/**
 * CLIENT-SEC-H2B regression — client-notification template update tenant-scope.
 *
 * Kapsam:
 * - same-tenant update başarılı.
 * - cross-tenant update reddedilir (NotFoundException).
 * - nonexistent template AYNI sonucu verir (varlık ifşası yok).
 * - foreign kayıt hiç hedeflenmez (updateMany where'i tenantId taşır — TOCTOU'suz atomik desen).
 * - list/create davranışı DEĞİŞMEDİ (bu spec'in kapsamı dışı, dokunulmadı).
 *
 * F07 R03 PR-7: güncelleme artık `isSystem` ile ayrışan İKİ koşullu updateMany'dir (sistem
 * şablonunda yalnız konu / gövde). Büro kapsamı iddiası aynı güçte kalır: HER updateMany çağrısının
 * where'i tam olarak `{ id, tenantId, isSystem }`'dir — tenantId'siz hiçbir yazım yoktur.
 */
describe('CLIENT-SEC-H2B — client-notification template tenant-scope', () => {
  /** `kind`: hedef satırın türü; yalnız `isSystem` koşulu eşleşen updateMany 1 satır etkiler. */
  const build = (kind: 'custom' | 'system' | 'none', findFirstResult: any) => {
    const prisma: any = {
      messageTemplate: {
        updateMany: jest.fn(async ({ where }: any) => ({
          count: (kind === 'custom' && where.isSystem === false) || (kind === 'system' && where.isSystem === true) ? 1 : 0,
        })),
        count: jest.fn(async ({ where }: any) => (kind === 'system' && where.isSystem === true ? 1 : 0)),
        findFirst: jest.fn().mockResolvedValue(findFirstResult),
      },
    };
    const service = new ClientNotificationService(prisma, {} as any);
    return { service, prisma };
  };
  const wheres = (prisma: any) => prisma.messageTemplate.updateMany.mock.calls.map(([arg]: any[]) => arg.where);
  const datas = (prisma: any) => prisma.messageTemplate.updateMany.mock.calls.map(([arg]: any[]) => arg.data);

  it('same-tenant update başarılı (özel şablon): tek atomik updateMany({id,tenantId,isSystem:false}) + tenant-scoped re-read', async () => {
    const updatedRow = { id: 'tpl-1', tenantId: 'tenant-A', name: 'Yeni Ad' };
    const { service, prisma } = build('custom', updatedRow);

    const res = await service.updateEmailTemplate('tenant-A', 'tpl-1', { name: 'Yeni Ad', isActive: false });

    expect(wheres(prisma)).toEqual([{ id: 'tpl-1', tenantId: 'tenant-A', isSystem: false }]);
    expect(datas(prisma)).toEqual([{ name: 'Yeni Ad', subject: undefined, body: undefined, isActive: false }]);
    expect(prisma.messageTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'tpl-1', tenantId: 'tenant-A' },
    });
    expect(res).toEqual(updatedRow);
  });

  it('same-tenant sistem şablonu: ikinci updateMany de tenant kapsamlıdır ve YALNIZ konu / gövde taşır', async () => {
    const updatedRow = { id: 'tpl-sys', tenantId: 'tenant-A', name: 'Sistem Adı' };
    const { service, prisma } = build('system', updatedRow);

    const res = await service.updateEmailTemplate('tenant-A', 'tpl-sys', {
      name: 'Yeni Ad', isActive: false, subject: 'Yeni konu', body: 'Yeni gövde',
    });

    expect(wheres(prisma)).toEqual([
      { id: 'tpl-sys', tenantId: 'tenant-A', isSystem: false },
      { id: 'tpl-sys', tenantId: 'tenant-A', isSystem: true },
    ]);
    // Sistem dalının yazdığı veri: ad ve etkinlik ANAHTAR olarak bile yok.
    expect(datas(prisma)[1]).toEqual({ subject: 'Yeni konu', body: 'Yeni gövde' });
    expect(prisma.messageTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'tpl-sys', tenantId: 'tenant-A' },
    });
    expect(res).toEqual(updatedRow);
  });

  it('same-tenant sistem şablonu, yalnız düşen alanlar (ad / etkinlik): YAZIM YOK; varlık tenant kapsamlı sayılır', async () => {
    const currentRow = { id: 'tpl-sys', tenantId: 'tenant-A', name: 'Sistem Adı', isActive: true };
    const { service, prisma } = build('system', currentRow);

    const res = await service.updateEmailTemplate('tenant-A', 'tpl-sys', { name: 'Yeni Ad', isActive: false });

    // Tek updateMany özel şablon koşuluyla denendi (0 satır); sistem satırına yazım yapılmadı.
    expect(wheres(prisma)).toEqual([{ id: 'tpl-sys', tenantId: 'tenant-A', isSystem: false }]);
    expect(prisma.messageTemplate.count).toHaveBeenCalledTimes(1);
    expect(prisma.messageTemplate.count).toHaveBeenCalledWith({ where: { id: 'tpl-sys', tenantId: 'tenant-A', isSystem: true } });
    expect(res).toEqual(currentRow);
  });

  it('cross-tenant update reddedilir: iki updateMany de count=0 → NotFoundException; tek okuma çağıranın bürosuyla sınırlı, re-read yok', async () => {
    const { service, prisma } = build('none', null);

    await expect(
      service.updateEmailTemplate('tenant-B', 'tpl-belongs-to-tenant-A', { name: 'x', subject: 'y' }),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Yapılan HER yazım denemesi çağıranın bürosuyla sınırlıdır; tenantId'siz where yok.
    expect(wheres(prisma)).toEqual([
      { id: 'tpl-belongs-to-tenant-A', tenantId: 'tenant-B', isSystem: false },
      { id: 'tpl-belongs-to-tenant-A', tenantId: 'tenant-B', isSystem: true },
    ]);
    expect(prisma.messageTemplate.count).not.toHaveBeenCalled();
    // R06 / S29: tek okuma metin denetimidir ve çağıranın bürosuyla sınırlıdır; güncelleme sonrası yeniden okuma yok.
    expect(prisma.messageTemplate.findFirst.mock.calls.map(([arg]: any[]) => arg.where)).toEqual([{ id: 'tpl-belongs-to-tenant-A', tenantId: 'tenant-B' }]);
  });

  it('cross-tenant, yalnız düşen alanlar: varlık sayımı da çağıranın bürosuyla sınırlı → NotFoundException; re-read yok', async () => {
    const { service, prisma } = build('none', null);

    await expect(
      service.updateEmailTemplate('tenant-B', 'tpl-belongs-to-tenant-A', { isActive: false }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(wheres(prisma)).toEqual([{ id: 'tpl-belongs-to-tenant-A', tenantId: 'tenant-B', isSystem: false }]);
    expect(prisma.messageTemplate.count.mock.calls).toEqual([
      [{ where: { id: 'tpl-belongs-to-tenant-A', tenantId: 'tenant-B', isSystem: true } }],
    ]);
    expect(prisma.messageTemplate.findFirst).not.toHaveBeenCalled();
  });

  it('nonexistent template AYNI sonucu verir (cross-tenant ile ayırt edilemez)', async () => {
    const { service } = build('none', null);

    await expect(
      service.updateEmailTemplate('tenant-A', 'nonexistent-id', { name: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cross-tenant ve nonexistent AYNI exception mesajını taşır (existence oracle yok)', async () => {
    const { service: svcCrossTenant } = build('none', null);
    const { service: svcNonexistent } = build('none', null);

    let crossTenantMsg = '';
    let nonexistentMsg = '';
    try {
      await svcCrossTenant.updateEmailTemplate('tenant-B', 'foreign-id', {});
    } catch (e: any) {
      crossTenantMsg = e.message;
    }
    try {
      await svcNonexistent.updateEmailTemplate('tenant-A', 'never-existed-id', {});
    } catch (e: any) {
      nonexistentMsg = e.message;
    }
    expect(crossTenantMsg).toBe(nonexistentMsg);
    expect(crossTenantMsg).not.toContain('foreign-id');
    expect(crossTenantMsg).not.toContain('tenant-B');
  });
});
