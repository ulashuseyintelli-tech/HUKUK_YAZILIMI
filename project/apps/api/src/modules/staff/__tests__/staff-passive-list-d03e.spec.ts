/**
 * FINAL-R01 D03-e — pasif personel kartının geçmişi ekrandan salt okunur açılır.
 *
 * Avukat listesindeki `includeInactive` emsalinin personel eşi: pasif kartlar yalnız F01 yetkilisine döner. Yetkisiz istek
 * sessizce aktif listeye düşürülmez, 403 alır. Parametresiz liste ve TCKN maskesi değişmez.
 */
import { ForbiddenException } from '@nestjs/common';
import { StaffController } from '../staff.controller';
import { StaffService } from '../staff.service';

const rows = [
  { id: 'aktif', firstName: 'Aktif', lastName: 'Kart', staffType: 'SEKRETER', tckn: '12345678901', isActive: true },
  { id: 'pasif', firstName: 'Pasif', lastName: 'Kart', staffType: 'MUHASEBE', tckn: '12345678902', isActive: false },
];
const req = { user: { id: 'u9', tenantId: 't1' } };

const buildService = () => {
  const prisma: any = {
    staffMember: {
      findMany: jest.fn(({ where }: any) => Promise.resolve(rows.filter((row) => where.isActive === undefined || row.isActive === where.isActive))),
    },
  };
  return { service: new StaffService(prisma), findMany: prisma.staffMember.findMany as jest.Mock };
};
const buildController = (authorized: boolean) => {
  const { service, findMany } = buildService();
  const officeApproval: any = { isF01ActorAuthorized: jest.fn().mockResolvedValue(authorized) };
  return { controller: new StaffController(service, officeApproval), findMany, officeApproval };
};

describe('D03-e — pasif personel listesi', () => {
  it('parametresiz liste değişmez: yalnız aktif kartlar okunur', async () => {
    const { service, findMany } = buildService();
    expect((await service.findAll('t1')).map((row) => row.id)).toEqual(['aktif']);
    expect(findMany.mock.calls[0][0].where).toEqual({ tenantId: 't1', isActive: true });
  });

  it('pasif kartlar istenince aynı büronun bütün kartları TCKN maskesiyle döner', async () => {
    const { service, findMany } = buildService();
    const result = await service.findAll('t1', true);
    expect(findMany.mock.calls[0][0].where).toEqual({ tenantId: 't1' });
    expect(result.map((row) => [row.id, row.isActive, row.tckn])).toEqual([
      ['aktif', true, '123****01'],
      ['pasif', false, '123****02'],
    ]);
  });

  it('F01 yetkilisi pasif kartı görür; tür süzgeci pasif listede de uygulanır', async () => {
    const { controller, officeApproval } = buildController(true);
    const all: any = await controller.findAll(req, undefined, 'true');
    expect(all.data.map((row: any) => row.id)).toEqual(['aktif', 'pasif']);
    const filtered: any = await controller.findAll(req, 'MUHASEBE', 'true');
    expect(filtered.data.map((row: any) => row.id)).toEqual(['pasif']);
    expect(officeApproval.isF01ActorAuthorized).toHaveBeenCalledWith('u9', 't1');
  });

  it('yetkisiz aktör 403 alır, aktif listeye düşürülmez ve hiçbir satır okunmaz', async () => {
    const { controller, findMany } = buildController(false);
    await expect(controller.findAll(req, undefined, 'true')).rejects.toBeInstanceOf(ForbiddenException);
    expect(findMany).not.toHaveBeenCalled();
    // Aynı aktörün bugünkü aktif listesi (personel seçicileri) çalışmaya devam eder.
    const active: any = await controller.findAll(req);
    expect(active.data.map((row: any) => row.id)).toEqual(['aktif']);
    expect('tckn' in active.data[0]).toBe(false);
  });

  it.each(['false', '1', 'TRUE', ''])('yalnız açık "true" değeri pasif listeyi açar (%p)', async (value) => {
    const { controller } = buildController(true);
    const result: any = await controller.findAll(req, undefined, value);
    expect(result.data.map((row: any) => row.id)).toEqual(['aktif']);
  });
});
