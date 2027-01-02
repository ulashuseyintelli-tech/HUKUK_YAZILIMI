import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { UyapController } from '../uyap.controller';
import { UyapXmlService } from '../uyap-xml.service';
import type { PrismaService } from '../../../prisma/prisma.service';

/**
 * DBP-P2-UYAP-CONTRACT-A-P01 — LEGACY SURFACE TRUTHFULNESS CONTAINMENT (F1–F5).
 *
 * Bu suite, legacy Contract A yüzeyinin resmî UYAP uyumluluğu ve
 * gerçek iletim konusunda yanlış güvence ÜRETMEDİĞİNİ kilitler. Kapsam: yalnız response
 * metadata / validation semantics / STUB response / label / yorum / dead-code temizliği.
 */

const SVC_DIR = resolve(__dirname, '..');
const WEB_CASE_DIR = resolve(__dirname, '..', '..', '..', '..', '..', 'web', 'src', 'components', 'case');

function readSvc(file: string): string {
  return readFileSync(resolve(SVC_DIR, file), 'utf8');
}
function readWeb(file: string): string {
  return readFileSync(resolve(WEB_CASE_DIR, file), 'utf8');
}

function controllerHarness(overrides: {
  submitResult?: { success: boolean; evkNo?: string; errorMessage?: string };
  validation?: { isValid: boolean; errors: string[] };
} = {}) {
  const generatedXml = '<exchangeData><dosyalar><dosya /></dosyalar></exchangeData>';
  const uyapService = {
    queryCaseStatus: jest.fn().mockResolvedValue({ data: { localStatus: 'TEST' } }),
    validateCasePoaForUyap: jest.fn().mockResolvedValue({ isValid: true, errors: [] }),
    submitDocument: jest
      .fn()
      .mockResolvedValue(overrides.submitResult ?? { success: true, evkNo: 'DOC-123456' }),
  };
  const xmlService = {
    generateFromCase: jest.fn().mockResolvedValue(generatedXml),
    validateXml: jest
      .fn()
      .mockReturnValue(
        overrides.validation ?? {
          isValid: true,
          errors: [],
          validationMode: 'LOCAL_STRUCTURAL_PRECHECK',
          officialDtdValidated: false,
        },
      ),
  };
  const guidedObserve = { observe: jest.fn().mockResolvedValue(undefined) };
  const controller = new UyapController(
    uyapService as never,
    xmlService as never,
    guidedObserve as never,
  );
  return { controller, uyapService, xmlService, guidedObserve, generatedXml };
}

describe('P01 F1 — preview legacy/noncompliant envelope', () => {
  it('preview response resmî sözleşme uyumluluğu iddia etmez, official version 2024.03 döndürmez', async () => {
    const { controller } = controllerHarness();
    const res: any = await controller.generateXmlFromCase('case-1', 'tenant-1', 'user-1');

    expect(res.contractMode).toBe('LEGACY_LOCAL');
    expect(res.officialContractCompliant).toBe(false);
    expect(res.officialContractVersion).toBeNull();
    expect(res.cutoverStatus).toBe('HOLD');

    // (2) official version 2024.03 hiçbir alanda dönmemeli
    expect(res.version).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain('2024.03');
  });
});

describe('P01 F2 — validation semantics (local precheck, resmî DTD DEĞİL)', () => {
  const service = new UyapXmlService({} as unknown as PrismaService);
  const validXml =
    '<exchangeData><dosyalar><dosya dosyaTipi="1" takipTuru="1" mahiyetKodu="1007">' +
    '<taraf sira="1" rolTur="2"></taraf><alacakKalemi></alacakKalemi></dosya></dosyalar></exchangeData>';

  it('validateXml LOCAL_STRUCTURAL_PRECHECK + officialDtdValidated=false döner', () => {
    const r = service.validateXml(validXml);
    expect(r.validationMode).toBe('LOCAL_STRUCTURAL_PRECHECK');
    expect(r.officialDtdValidated).toBe(false);
  });

  it('yapısal ön-kontrolü geçen XML dahi resmî geçerli olarak raporlanmaz (isValid=true ama officialDtdValidated=false)', () => {
    const r = service.validateXml(validXml);
    expect(r.isValid).toBe(true);
    expect(r.officialDtdValidated).toBe(false);
  });

  it('yapısal eksik XML için isValid=false; yine officialDtdValidated=false', () => {
    const r = service.validateXml('<not-exchange/>');
    expect(r.isValid).toBe(false);
    expect(r.officialDtdValidated).toBe(false);
    expect(r.validationMode).toBe('LOCAL_STRUCTURAL_PRECHECK');
  });
});

describe('P01 F3 — submit STUB doğruluğu (gerçek iletim / sahte EVK yok)', () => {
  it('submit response mode=STUB, transmitted=false, evkNo=null; sahte EVK ve "kuyruğa alındı" yok', async () => {
    const { controller } = controllerHarness();
    const res: any = await controller.submitXmlToUyap('case-1', 'tenant-1', {
      user: { id: 'user-1', tenantId: 'tenant-1' },
    });

    expect(res.mode).toBe('STUB');
    expect(res.transmitted).toBe(false);
    expect(res.evkNo).toBeNull();
    // stub referansı taşınabilir ama resmî EVK olarak sunulamaz
    expect(res.stubReference).toBe('DOC-123456');
    expect(res.message).toContain('Yerel simülasyon');
    const blob = JSON.stringify(res);
    expect(blob).not.toContain('UYAP kuyruğuna alındı');
    expect(blob).not.toContain('kuyruğa alındı');
  });
});

describe('Y-60 — gönderim yanıtı kimlik numarası taşımaz', () => {
  it('gönderilen belge numarayı tam taşır; yanıttaki önizleme maskelidir', async () => {
    const xml = '<exchangeData><tcKimlikNo>10000000146</tcKimlikNo><vergiNo>1234567890</vergiNo></exchangeData>';
    const { controller, uyapService, xmlService } = controllerHarness();
    xmlService.generateFromCase.mockResolvedValue(xml);
    const res: any = await controller.submitXmlToUyap('case-1', 'tenant-1', { user: { id: 'user-1', tenantId: 'tenant-1' } });
    expect(xmlService.generateFromCase).toHaveBeenCalledWith('case-1', 'tenant-1', 'UYAP_SUBMISSION');
    expect(Buffer.from(uyapService.submitDocument.mock.calls[0][0].documentContent, 'base64').toString('utf8')).toBe(xml);
    expect(JSON.stringify(res)).not.toMatch(/10000000146|1234567890/);
    expect(res.xml).toContain('<tcKimlikNo>100****46</tcKimlikNo>');
  });
});

describe('P01 F4 — yanlış-authority yorum/iddiaları kaldırıldı', () => {
  it('uyap-xml.service.ts "Resmi UYAP exchange.dtd formatına uygun" iddiası taşımaz', () => {
    const s = readSvc('uyap-xml.service.ts');
    expect(s).not.toContain('Resmi UYAP exchange.dtd formatına uygun');
    expect(s).toContain('NOT PROVEN CONTRACT-COMPLIANT');
  });

  it('schemas/exchange.dtd LOCAL/LEGACY olarak nitelenir; "Versiyon: 2024.03" authority iması taşımaz', () => {
    const d = readSvc('schemas/exchange.dtd');
    expect(d).toContain('NOT THE OFFICIAL UYAP exchange.dtd');
    expect(d).not.toContain('Versiyon: 2024.03');
  });
});

describe('P01 F5 — duplicate role-table export guard', () => {
  it('eski rol / mahiyet / faiz tabloları kaldırıldı; kod listesi tek dosyadadır (karar 27.12.2026)', () => {
    expect(existsSync(resolve(SVC_DIR, 'uyap-codes.ts'))).toBe(false);
    for (const file of ['uyap-faiz-turleri.ts', 'uyap-mahiyet-kodlari.ts']) expect(existsSync(resolve(SVC_DIR, '../../config', file))).toBe(false);
    for (const table of ['UYAP_ROL_TURLERI', 'UYAP_MAHIYET_KODLARI', 'UYAP_PARA_BIRIMLERI', "'1007'"]) expect(readSvc('uyap-xml.service.ts')).not.toContain(table);
  });
});

describe('P01 F7 — frontend truthful-label regression', () => {
  it('UyapXmlPanel.tsx yanıltıcı etiketler taşımaz, doğru etiketleri taşır', () => {
    const p = readWeb('UyapXmlPanel.tsx');
    expect(p).not.toContain('exchange.dtd v2024.03');
    expect(p).not.toContain('XML doğrulama başarılı');
    expect(p).not.toContain('Gönderim Başarılı');
    expect(p).toContain('resmî UYAP ile doğrulanmamış');
    expect(p).toContain('Gerçek UYAP iletimi yapılmadı');
  });

  it('XmlImport.tsx etiketi resmî uyumluluk iması taşımaz', () => {
    const x = readWeb('XmlImport.tsx');
    expect(x).not.toContain('exchange.dtd formatında UYAP XML dosyası');
    expect(x).toContain('doğrulanmamış');
  });
});

describe('P01 F9 — eski biçimli XML üretilmez', () => {
  it('servis eski yerel zarfı ve 1..10 rol kodlarını yazan yöntemleri taşımaz', () => {
    for (const method of ['generateExchangeXml', 'generateXml', 'mapDebtorRoleToUyapKod']) expect(method in UyapXmlService.prototype).toBe(false);
  });
});

describe('P01 F10 — no schema/migration/official-builder assertion', () => {
  it('uyap-xml.service.ts official builder içermez (official builder / resmî rolID 21-71 eklenmedi)', () => {
    const s = readSvc('uyap-xml.service.ts');
    expect(s).not.toContain('OfficialExchangeBuilder');
    expect(s).not.toContain("rolID");
  });
});
