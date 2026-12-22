/**
 * PR-ASSIGN-2a — CaseService.assignCaseStaff + auditStaffAssignment davranış testi.
 *
 * Karar (Ulaş onayı): dto.staff verilmişse SEÇİM KANONİK OTORİTEDİR (isDefaultForNewCases ile
 * MERGE YOK); dto.staff verilmezse mevcut default davranışı AYNEN korunur. staffMemberId dedupe;
 * tenant ownership (cross-tenant/nonexistent → BadRequestException); audit: "dosyaya personel ekleme".
 *
 * Helper saf olarak tx üzerinde çalışır → izole test (case-create-instruments.spec deseni).
 */

import { BadRequestException } from '@nestjs/common';
import { CaseService } from '../case.service';
import { CaseStaffInputDto } from '../dto/case.dto';

describe('CaseService.assignCaseStaff (PR-ASSIGN-2a)', () => {
  const stub = {} as any;
  // RFA-016: constructor 10 dep (prisma + 9 servis) — helper yalnız tx kullanır, hepsi stub.
  const service = new CaseService(stub, stub, stub, stub, stub, stub, stub, stub, stub, stub);

  function mockTx(opts: { owned?: any[]; defaults?: any[] } = {}) {
    const created: any[] = [];
    const tx = {
      lockedStaffIds: new Set((opts.defaults ?? []).map(s => s.id)),
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
      staffMember: {
        findMany: jest.fn(async ({ where }: any) => {
          if (where?.id?.in) return opts.owned ?? []; // ownership sorgusu
          if (where?.isDefaultForNewCases) return opts.defaults ?? []; // default sorgusu
          return [];
        }),
      },
      caseStaff: {
        create: jest.fn(async ({ data }: any) => {
          created.push(data);
          return { id: `cs-${created.length}`, ...data };
        }),
      },
    } as any;
    return { tx, created };
  }

  const call = (tx: any, dtoStaff?: CaseStaffInputDto[]) =>
    (service as any).assignCaseStaff(tx, 'tenant-1', 'case-1', dtoStaff, tx.lockedStaffIds);

  it('(a) dto.staff verilince SADECE seçim yazılır; default OTOMATİK eklenmez', async () => {
    const { tx, created } = mockTx({ owned: [{ id: 's1', staffType: 'AVUKAT_KATIBI' }] });

    const res = await call(tx, [{ staffMemberId: 's1', roleOnCase: 'AVUKAT_KATIBI' }]);

    expect(res.selectionProvided).toBe(true);
    expect(created).toEqual([{ caseId: 'case-1', staffMemberId: 's1', roleOnCase: 'AVUKAT_KATIBI' }]);
    // default sorgusu (isDefaultForNewCases) HİÇ çalışmamalı (merge yok)
    const wheres = tx.staffMember.findMany.mock.calls.map((c: any) => c[0].where);
    expect(wheres.some((w: any) => w.isDefaultForNewCases)).toBe(false);
  });

  it('(a) boş dto.staff → hiç personel (deselection); default eklenmez', async () => {
    const { tx, created } = mockTx({ defaults: [{ id: 'd1', staffType: 'PERSONEL' }] });

    const res = await call(tx, []);

    expect(res.selectionProvided).toBe(true);
    expect(created).toHaveLength(0);
    expect(tx.staffMember.findMany).not.toHaveBeenCalled(); // requestedIds boş → sorgu yok
  });

  it('(b) dto.staff verilmezse eski isDefaultForNewCases davranışı AYNEN korunur', async () => {
    const { tx, created } = mockTx({
      defaults: [
        { id: 'd1', staffType: 'PERSONEL' },
        { id: 'd2', staffType: 'MUHASEBE' },
      ],
    });

    const res = await call(tx, undefined);

    expect(res.selectionProvided).toBe(false);
    expect(created).toEqual([
      { caseId: 'case-1', staffMemberId: 'd1', roleOnCase: 'PERSONEL' },
      { caseId: 'case-1', staffMemberId: 'd2', roleOnCase: 'MUHASEBE' },
    ]);
    expect(tx.staffMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 'tenant-1', isDefaultForNewCases: true, isActive: true }),
      }),
    );
  });

  it('F04: dondurulmuş varsayılanlar açılışı durdurmaz, çalışan personel eklenir', async () => {
    const defaults = [{ id: 's1', staffType: 'DIGER' }, { id: 's2', staffType: 'DIGER' }];
    const { tx, created } = mockTx({ defaults });
    const card = (id: string) => ({ id, isDefaultForNewCases: true, isActive: true });
    tx.$queryRaw = jest.fn().mockResolvedValueOnce([card('l1')]).mockResolvedValueOnce(defaults.map(d => card(d.id)));
    tx.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
      ({ action: where.entityId === 's2' ? 'STAFF_REACTIVATE' : 'OFFICE_ACCESS_FROZEN' }));
    const team = await (service as any).lockTeamEntriesInTx(tx, 'tenant-1', 'actor', {
      opening: true, defaultLawyers: true, defaultStaff: true,
    });
    await (service as any).assignCaseStaff(tx, 'tenant-1', 'case-1', undefined, team.staffIds);
    expect(created).toEqual([{ caseId: 'case-1', staffMemberId: 's2', roleOnCase: 'DIGER' }]);
  });

  it.each(['LAWYER', 'STAFF'])('F04: açık seçimde dondurulmuş varsayılan %s reddedilir', async kind => {
    const { tx } = mockTx();
    const card = { id: 'frozen', isDefaultForNewCases: true, isActive: true };
    tx.$queryRaw = jest.fn().mockResolvedValueOnce(kind === 'LAWYER' ? [card] : [])
      .mockResolvedValueOnce(kind === 'STAFF' ? [card] : []);
    tx.auditLog.findFirst.mockResolvedValue({ action: 'OFFICE_ACCESS_FROZEN' });
    await expect((service as any).lockTeamEntriesInTx(tx, 'tenant-1', 'actor', {
      opening: true, defaultLawyers: true, defaultStaff: false,
      ...(kind === 'LAWYER' ? { lawyerIds: [card.id] } : { staffIds: [card.id] }),
    })).rejects.toMatchObject({ status: 409, response: { code: 'OFFBOARDING_IN_PROGRESS' } });
  });

  it('F04: kilitli kümeden sonra eklenen varsayılan personel için hiçbir atama yazılmaz', async () => {
    const { tx, created } = mockTx({ defaults: [{ id: 'late', staffType: 'PERSONEL' }] });
    await expect((service as any).assignCaseStaff(tx, 'tenant-1', 'case-1', undefined, new Set()))
      .rejects.toMatchObject({ status: 409 });
    expect(created).toEqual([]);
  });

  it('(FU) dto.staff null → crash YOK, default davranışa düşer (Array.isArray guard; undefined gibi)', async () => {
    // @IsOptional() null'a izin verir → servise null gelebilir; eski `!== undefined` guard'ı null.map ile çökerdi.
    const { tx, created } = mockTx({ defaults: [{ id: 'd1', staffType: 'PERSONEL' }] });

    const res = await call(tx, null as any);

    expect(res.selectionProvided).toBe(false); // null = seçim YOK → default yol
    expect(created).toEqual([{ caseId: 'case-1', staffMemberId: 'd1', roleOnCase: 'PERSONEL' }]);
    expect(tx.staffMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ isDefaultForNewCases: true }) }),
    );
  });

  it('(c) cross-tenant / nonexistent staffMemberId reddedilir (BadRequest, create yok)', async () => {
    const { tx, created } = mockTx({ owned: [{ id: 's1', staffType: 'PERSONEL' }] }); // s2 owned değil

    await expect(
      call(tx, [{ staffMemberId: 's1' }, { staffMemberId: 's2' }]),
    ).rejects.toThrow(BadRequestException);

    expect(created).toHaveLength(0);
    expect(tx.caseStaff.create).not.toHaveBeenCalled();
  });

  it('(d) duplicate staffMemberId tek kayıt olur (dedupe)', async () => {
    const { tx, created } = mockTx({ owned: [{ id: 's1', staffType: 'PERSONEL' }] });

    const res = await call(tx, [{ staffMemberId: 's1' }, { staffMemberId: 's1' }]);

    expect(created).toHaveLength(1);
    expect(res.assigned).toEqual([{ staffMemberId: 's1', roleOnCase: 'PERSONEL' }]);
    expect(tx.staffMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ['s1'] } }) }),
    );
  });

  it('(d) roleOnCase verilmezse StaffMember.staffType kullanılır', async () => {
    const { tx, created } = mockTx({ owned: [{ id: 's1', staffType: 'SEKRETER' }] });

    await call(tx, [{ staffMemberId: 's1' }]); // roleOnCase yok

    expect(created[0].roleOnCase).toBe('SEKRETER');
  });

  it('(e) auditStaffAssignment → auditService.log CASE_STAFF üretir', async () => {
    const auditLog = jest.fn();
    (service as any).auditService = { log: auditLog };

    await (service as any).auditStaffAssignment('tenant-1', 'case-1', [
      { staffMemberId: 's1', roleOnCase: 'PERSONEL' },
    ]);

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        action: 'CREATE',
        entityType: 'CASE_STAFF',
        entityId: 'case-1',
        newValues: { staff: [{ staffMemberId: 's1', roleOnCase: 'PERSONEL' }] },
      }),
    );
  });

  it('(e) auditStaffAssignment boş listede log ÜRETMEZ (default yol ek audit yok)', async () => {
    const auditLog = jest.fn();
    (service as any).auditService = { log: auditLog };

    await (service as any).auditStaffAssignment('tenant-1', 'case-1', []);

    expect(auditLog).not.toHaveBeenCalled();
  });
});
