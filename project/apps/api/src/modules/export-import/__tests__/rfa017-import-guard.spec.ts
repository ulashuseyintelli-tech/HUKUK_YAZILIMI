/**
 * RFA-017 — Excel client import duplicate-guard bypass kapanışı.
 *
 * Eskiden importClientsFromExcel düz `prisma.client.create` çağırıyordu → ClientService.create
 * duplicate-guard'ı (tckn/vkn dedup + soft-delete reactivate) BYPASS ediliyordu → re-import'ta
 * sessiz duplicate (Client'ta tckn/vkn UNIQUE yok). Fix: import artık guard'lı ClientService.create'e
 * delege eder (guard tek-kaynak, replike YOK).
 *
 * Bu test importun:
 *  - prisma.client.create DEĞİL, clientService.create çağırdığını (delegasyon),
 *  - tenantId'yi doğru geçtiğini (tenant izolasyonu ClientService'in tenant-scoped guard'ında),
 *  - genişletilen mevcut Client kolonlarını (isForeigner/nationality/companyType/mersisNo/
 *    ticaretSicilNo/postalCode) data'da taşıdığını
 * doğrular. Gerçek DB-count (re-import→tek client, reactivate, alan persist) ayrıca canlı e2e ile.
 */

import { ConflictException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { ExportImportService } from '../export-import.service';

async function buildExcelBuffer(rows: (string | Date | undefined)[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Müvekkiller');
  // Satır 1 = başlık (import i=2'den başlar)
  ws.addRow(['Tip', 'Ad', 'Soyad', 'TCKN', 'Cinsiyet', 'Doğum', 'Yabancı', 'Uyruk', 'Kurum', 'VKN', 'Vergi D.', 'Şirket Tipi', 'MERSİS', 'Tic.Sicil', 'Kuruluş', 'Telefon', 'E-posta', 'Adres', 'İl', 'İlçe', 'Posta', 'Tahsil', 'Feragat', 'Sulh', 'Serbest', 'Not']);
  for (const r of rows) ws.addRow(r);
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

describe('RFA-017 importClientsFromExcel — guard delegasyonu', () => {
  it('geçerli satır → prisma DEĞİL clientService.create çağrılır; tenantId + genişletilen alanlar geçer', async () => {
    const prisma = { client: { create: jest.fn() } } as any; // çağrılmamalı
    const clientService = { create: jest.fn(async (_t: string, _d: any) => ({ id: 'c1' })) } as any;
    const svc = new ExportImportService(prisma, clientService);

    // PERSON satırı: col7 Yabancı=EVET, col8 Uyruk=Alman, col12 ŞirketTipi (boş), col13 MERSİS, col21 Posta=34000
    const buf = await buildExcelBuffer([
      ['PERSON', 'Ahmet', 'Yılmaz', '11111111111', 'E', undefined, 'EVET', 'Alman', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, '34000'],
    ]);

    const result = await svc.importClientsFromExcel('tenant-1', buf, { userId: 'fixture-actor', tenantId: 'tenant-1', role: 'ADMIN' });

    expect(result.success).toBe(1);
    expect(prisma.client.create).not.toHaveBeenCalled(); // bypass kapandı
    expect(clientService.create).toHaveBeenCalledTimes(1);
    const [tenantArg, dataArg] = clientService.create.mock.calls[0];
    expect(tenantArg).toBe('tenant-1'); // tenant izolasyonu guard'a doğru tenantId ile gider
    expect(dataArg.tckn).toBe('11111111111');
    expect(dataArg.firstName).toBe('Ahmet');
    expect(dataArg.lastName).toBe('Yılmaz');
    expect(dataArg.isForeigner).toBe(true);      // parseBoolean(EVET)
    expect(dataArg.nationality).toBe('Alman');
    expect(dataArg.postalCode).toBe('34000');
  });

  it('COMPANY satırı → vkn + companyType/mersisNo/ticaretSicilNo data\'da taşınır', async () => {
    const clientService = { create: jest.fn(async (_t: string, _d: any) => ({ id: 'c2' })) } as any;
    const svc = new ExportImportService({} as any, clientService);

    const buf = await buildExcelBuffer([
      ['COMPANY', undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'ACME A.Ş.', '1234567890', 'Büyük VD', 'Anonim', 'MERSIS-1', 'TS-1', undefined, undefined, undefined, undefined, undefined, undefined, undefined],
    ]);

    const result = await svc.importClientsFromExcel('tenant-1', buf, { userId: 'fixture-actor', tenantId: 'tenant-1', role: 'ADMIN' });

    expect(result.success).toBe(1);
    const dataArg = clientService.create.mock.calls[0][1];
    expect(dataArg.vkn).toBe('1234567890');
    expect(dataArg.companyName).toBe('ACME A.Ş.');
    expect(dataArg.companyType).toBe('Anonim');
    expect(dataArg.mersisNo).toBe('MERSIS-1');
    expect(dataArg.ticaretSicilNo).toBe('TS-1');
  });

  it('zorunlu alan eksik (PERSON ad/soyad yok) → clientService.create çağrılmaz, errors\'a düşer', async () => {
    const clientService = { create: jest.fn() } as any;
    const svc = new ExportImportService({} as any, clientService);

    const buf = await buildExcelBuffer([['PERSON', undefined, undefined, '22222222222']]);

    const result = await svc.importClientsFromExcel('tenant-1', buf, { userId: 'fixture-actor', tenantId: 'tenant-1', role: 'ADMIN' });

    expect(result.success).toBe(0);
    expect(result.errors.length).toBe(1);
    expect(clientService.create).not.toHaveBeenCalled();
  });

  it('tarih hücresi ve YYYY-AA-GG metni günü taşır; başka biçim satır hatasıdır (gün sessizce kaymaz ya da düşmez)', async () => {
    const clientService = { create: jest.fn(async (_t: string, _d: any) => ({ id: 'c3' })) } as any;
    const svc = new ExportImportService({} as any, clientService);
    const birth = (value: string | Date) => ['PERSON', 'Sentetik', 'Kişi', undefined, undefined, value];
    const buf = await buildExcelBuffer([birth('1985-05-15'), birth(new Date('1985-05-15T00:00:00.000Z')), birth('01.02.1985'), birth('1985'), birth('1985-02-30')]);

    const result = await svc.importClientsFromExcel('tenant-1', buf, { userId: 'fixture-actor', tenantId: 'tenant-1', role: 'ADMIN' });

    expect(clientService.create.mock.calls.map(([, data]: any[]) => data.birthDate?.toISOString())).toEqual(['1985-05-15T00:00:00.000Z', '1985-05-15T00:00:00.000Z']);
    expect(result.errors).toEqual([4, 5, 6].map((row) => ({ row, message: 'Doğum tarihi takvimde olan bir gün olmalı (YYYY-AA-GG).' })));
  });

  // P0.6 — import actor attribution: AuditLog.userId null kalmasın diye actor create'e threadlenir.
  // OWN-13 I02-R1: aktarılan bağlam ARTIK yalnız `{userId}` değil, TAM yetki bağlamıdır
  // (userId + tenantId + role) — yetki kapısı servis sınırında bu bağlamı kullanır.
  it('P0.6: actor verilince clientService.create 3. argümanda TAM bağlamla çağrılır', async () => {
    const clientService = { create: jest.fn(async () => ({ id: 'c1' })) } as any;
    const svc = new ExportImportService({} as any, clientService);
    const buf = await buildExcelBuffer([['PERSON', 'Ahmet', 'Yılmaz', '11111111111']]);
    await svc.importClientsFromExcel('tenant-1', buf, { userId: 'user-42', tenantId: 'tenant-1', role: 'ADMIN' });
    expect(clientService.create.mock.calls[0][2]).toEqual({
      userId: 'user-42',
      tenantId: 'tenant-1',
      role: 'ADMIN',
    });
  });

  // OWN-13 I02-R1: ESKİ davranış ("actorUserId yoksa 3. argüman undefined") KASITLI OLARAK
  // KALDIRILDI — tam olarak o yol, yetki kapısını atlayan bypass'tı. Yeni sözleşme: verilen
  // bağlam VERBATIM iletilir; `undefined`e düşürülmez, sessizce zenginleştirilmez.
  it('R1: eksik bağlam undefined-e DÜŞÜRÜLMEZ, verbatim iletilir (bypass yolu kapalı)', async () => {
    const clientService = { create: jest.fn(async () => ({ id: 'c1' })) } as any;
    const svc = new ExportImportService({} as any, clientService);
    const buf = await buildExcelBuffer([['PERSON', 'Ahmet', 'Yılmaz', '11111111111']]);
    await svc.importClientsFromExcel('tenant-1', buf, { userId: '', tenantId: 'tenant-1', role: '' });
    const forwarded = clientService.create.mock.calls[0][2];
    expect(forwarded).not.toBeUndefined();
    expect(forwarded).toEqual({ userId: '', tenantId: 'tenant-1', role: '' });
  });

  // CL-R04 (owner 2026-10-29/30): mükerrer kimlik artık servis sınırında 409 döner (kapsam dışı / pasif) ya da kapsam içi
  // aktif kayıt `_existingReturned` ile gelir. Her iki durumda satır YAZILMAZ ve "atlandı" sayılır — hata DEĞİL, başarı DEĞİL.
  it('CL-R04: 409 DUPLICATE_IDENTITY / _existingReturned satırları skipped sayılır; success ve errors şişmez; öteki hatalar errors kalır', async () => {
    let call = 0;
    const clientService = { create: jest.fn(async () => {
      call++;
      if (call === 1) throw new ConflictException({ code: 'DUPLICATE_IDENTITY', message: 'mevcut' });
      if (call === 2) return { id: 'existing', _existingReturned: true };
      if (call === 3) throw new ConflictException({ code: 'DUPLICATE_IDENTITY_INACTIVE', message: 'pasif' });
      if (call === 4) throw new Error('başka hata');
      return { id: 'c-new' };
    }) } as any;
    const svc = new ExportImportService({} as any, clientService);
    const buf = await buildExcelBuffer([
      ['PERSON', 'Bir', 'Kişi', '11111111111'],
      ['PERSON', 'İki', 'Kişi', '22222222222'],
      ['PERSON', 'Üç', 'Kişi', '33333333333'],
      ['PERSON', 'Dört', 'Kişi', '44444444444'],
      ['PERSON', 'Beş', 'Kişi', '55555555555'],
    ]);

    const result = await svc.importClientsFromExcel('tenant-1', buf, { userId: 'u1', tenantId: 'tenant-1', role: 'ADMIN' });

    expect(result.success).toBe(1);
    expect(result.skipped.map((s) => s.row)).toEqual([2, 3, 4]);
    expect(result.errors).toEqual([{ row: 5, message: 'başka hata' }]);
    expect(JSON.stringify(result)).not.toContain('existing'); // atlanan satırda id/profil taşınmaz
  });
});
