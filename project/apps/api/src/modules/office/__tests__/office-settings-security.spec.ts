/**
 * Faz-B güvenlik (service seviyesi): GET /office secret maskeleme + ayar değişikliği audit.
 * ACT-02: at-rest AES-256-GCM şifreleme (updateSmtpSettings/updateSmsSettings encrypt,
 * getFullSmtpSettings/getFullSmsSettings decrypt; legacy düz-metin geriye-uyumlu okunur).
 *
 * Kapatılan açıklar:
 *  1) GET /office HAM Office satırını döndürüp düz-metin smtpPass/smsApiKey/smsApiSecret
 *     sızdırıyordu → getPublicOffice secret'ları maskeler; internal getFull* HAM kalır.
 *  2) Ayar değişiklikleri AuditLog'a yazılmıyordu → update* artık audit.log çağırır.
 *     Secret'lar oldValues/newValues içinde maskeli (AuditLog ikinci sızıntı kanalı OLMASIN).
 *  3) (ACT-02) Şema "şifrelenmiş" diyordu ama DB'de düz-metin saklanıyordu → artık gerçekten
 *     at-rest şifreli; ROW fixture'daki "TOP-SECRET"/"KEY-123"/"SECRET-XYZ" bilinçli olarak
 *     LEGACY düz-metin formatında (enc:v1: öneki yok) — geriye-uyumluluk testi için.
 */

import { withFinanceManager } from '../../work-scope-permission/__tests__/finance-manager-stub';
import { OfficeService } from "../office.service";
import { isEncryptedCredential } from "../office-credential-encryption.util";

const ROW = {
  id: "o1",
  tenantId: "t1",
  name: "Büro",
  smtpHost: "smtp.x",
  smtpUser: "u",
  smtpPass: "TOP-SECRET",
  smsProvider: "netgsm",
  smsApiKey: "KEY-123",
  smsApiSecret: "SECRET-XYZ",
  bankAccounts: [],
  lawyers: [],
};

const ORIGINAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY;

function makeService(officeRow: any) {
  const prisma = {
    office: {
      findUnique: jest.fn().mockResolvedValue(officeRow),
      create: jest.fn().mockResolvedValue(officeRow),
      update: jest
        .fn()
        .mockImplementation(({ data }: any) => Promise.resolve({ ...officeRow, ...data })),
    },
    tenant: { findUnique: jest.fn().mockResolvedValue({ id: "t1", name: "B" }) },
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  withFinanceManager(prisma, "user-1");
  const service = new OfficeService(prisma as any, audit as any);
  return { service, prisma, audit };
}

describe("OfficeService Faz-B security: GET maskeleme + audit", () => {
  beforeEach(() => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = "test-encryption-key-office-spec";
  });
  afterEach(() => {
    if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    else process.env.CREDENTIAL_ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
  });

  it("getPublicOffice → secret alanlar maskeli, secret-olmayanlar aynen", async () => {
    const { service } = makeService(ROW);
    const out: any = await service.getPublicOffice("t1");
    expect(out.smtpPass).toBe("********");
    expect(out.smsApiKey).toBe("********");
    expect(out.smsApiSecret).toBe("********");
    expect(out.smtpHost).toBe("smtp.x"); // secret değil → aynen
    expect(out.name).toBe("Büro");
  });

  it("getPublicOffice → boş secret null kalır ('********' uydurmaz)", async () => {
    const { service } = makeService({ ...ROW, smtpPass: null, smsApiKey: "", smsApiSecret: null });
    const out: any = await service.getPublicOffice("t1");
    expect(out.smtpPass).toBeNull();
    expect(out.smsApiKey).toBeNull();
    expect(out.smsApiSecret).toBeNull();
  });

  it("getFullSmtpSettings (internal) → HAM smtpPass döner (gönderim için maskelenmez)", async () => {
    const { service } = makeService(ROW);
    const full = await service.getFullSmtpSettings("t1");
    expect(full.smtpPass).toBe("TOP-SECRET");
  });

  it("[ACT-02] getFullSmtpSettings → LEGACY düz-metin (enc:v1: öneki yok) geriye-uyumlu okunur (backfill gerekmez)", async () => {
    const { service } = makeService(ROW); // ROW.smtpPass = "TOP-SECRET", şifrelenmemiş
    expect(isEncryptedCredential(ROW.smtpPass)).toBe(false);
    const full = await service.getFullSmtpSettings("t1");
    expect(full.smtpPass).toBe("TOP-SECRET");
  });

  it("[ACT-02] updateSmtpSettings → smtpPass DB'ye ŞİFRELİ yazılır (düz-metin persist edilmez)", async () => {
    const { service, prisma } = makeService(ROW);
    await service.updateSmtpSettings("t1", { smtpPass: "BRAND-NEW-PASS" }, "user-1");
    const persisted = prisma.office.update.mock.calls[0][0].data.smtpPass;
    expect(persisted).not.toBe("BRAND-NEW-PASS");
    expect(isEncryptedCredential(persisted)).toBe(true);
  });

  it("[ACT-02] updateSmtpSettings→getFullSmtpSettings round-trip: yeni parola şifrelenir, sonra doğru çözülür", async () => {
    const { service, prisma } = makeService(ROW);
    await service.updateSmtpSettings("t1", { smtpPass: "ROUND-TRIP-PASS" }, "user-1");
    const persistedRow = { ...ROW, ...prisma.office.update.mock.calls[0][0].data };
    const { service: service2 } = makeService(persistedRow);
    const full = await service2.getFullSmtpSettings("t1");
    expect(full.smtpPass).toBe("ROUND-TRIP-PASS");
  });

  it("[ACT-02] updateSmsSettings → smsApiKey/smsApiSecret DB'ye ŞİFRELİ yazılır", async () => {
    const { service, prisma } = makeService(ROW);
    await service.updateSmsSettings("t1", { smsApiKey: "NEW-KEY", smsApiSecret: "NEW-SECRET" }, "user-1");
    const persisted = prisma.office.update.mock.calls[0][0].data;
    expect(persisted.smsApiKey).not.toBe("NEW-KEY");
    expect(persisted.smsApiSecret).not.toBe("NEW-SECRET");
    expect(isEncryptedCredential(persisted.smsApiKey)).toBe(true);
    expect(isEncryptedCredential(persisted.smsApiSecret)).toBe(true);
  });

  it("[ACT-02] CREDENTIAL_ENCRYPTION_KEY yokken updateSmtpSettings(smtpPass) → THROW, prisma.update ÇAĞRILMAZ (fail-closed)", async () => {
    delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    const { service, prisma } = makeService(ROW);
    await expect(service.updateSmtpSettings("t1", { smtpPass: "X" }, "user-1")).rejects.toThrow();
    expect(prisma.office.update).not.toHaveBeenCalled();
  });

  it("[ACT-02] CREDENTIAL_ENCRYPTION_KEY yokken updateSmsSettings(smsApiKey) → THROW, prisma.update ÇAĞRILMAZ (fail-closed)", async () => {
    delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    const { service, prisma } = makeService(ROW);
    await expect(service.updateSmsSettings("t1", { smsApiKey: "X" }, "user-1")).rejects.toThrow();
    expect(prisma.office.update).not.toHaveBeenCalled();
  });

  it("[ACT-02] CREDENTIAL_ENCRYPTION_KEY yokken yalnız smtpHost güncellenirse (smtpPass YOK) → anahtar GEREKMEZ, başarılı", async () => {
    delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    const { service, prisma } = makeService(ROW);
    await expect(service.updateSmtpSettings("t1", { smtpHost: "smtp.new.com" }, "user-1")).resolves.toBeDefined();
    expect(prisma.office.update).toHaveBeenCalledTimes(1);
    expect(prisma.office.update.mock.calls[0][0].data.smtpHost).toBe("smtp.new.com");
  });

  it("update() → audit.log OFFICE_SETTINGS + userId + sadece gönderilen alanın diff'i", async () => {
    const { service, audit } = makeService(ROW);
    await service.update("t1", { name: "Yeni Ad" }, "user-1");
    expect(audit.log).toHaveBeenCalledTimes(1);
    const arg = audit.log.mock.calls[0][0];
    expect(arg.entityType).toBe("OFFICE_SETTINGS");
    expect(arg.action).toBe("UPDATE");
    expect(arg.userId).toBe("user-1");
    expect(arg.entityId).toBe("o1");
    expect(arg.oldValues).toEqual({ name: "Büro" });
    expect(arg.newValues).toEqual({ name: "Yeni Ad" });
  });

  it("updateSmtpSettings() → audit'te smtpPass MASKELİ (düz-metin loglanmaz), secret-olmayan gerçek", async () => {
    const { service, audit } = makeService(ROW);
    await service.updateSmtpSettings("t1", { smtpPass: "BRAND-NEW-PASS", smtpHost: "smtp.y" }, "user-1");
    const arg = audit.log.mock.calls[0][0];
    expect(arg.oldValues.smtpPass).toBe("********");
    expect(arg.newValues.smtpPass).toBe("********");
    expect(arg.newValues.smtpPass).not.toBe("BRAND-NEW-PASS"); // düz-metin SIZMAZ
    expect(arg.newValues.smtpHost).toBe("smtp.y"); // secret değil → gerçek değer
    expect(arg.metadata.section).toBe("SMTP");
  });

  it("updateSmsSettings() → smsApiKey/smsApiSecret audit'te maskeli", async () => {
    const { service, audit } = makeService(ROW);
    await service.updateSmsSettings(
      "t1",
      { smsApiKey: "NEW-KEY", smsApiSecret: "NEW-SECRET", smsSender: "BARO" },
      "user-1"
    );
    const arg = audit.log.mock.calls[0][0];
    expect(arg.newValues.smsApiKey).toBe("********");
    expect(arg.newValues.smsApiSecret).toBe("********");
    expect(arg.newValues.smsSender).toBe("BARO");
    expect(arg.metadata.section).toBe("SMS");
  });

  it("update prisma.office.update'i ÇAĞIRIR ve güncel satırı döndürür (audit yan-etki, dönüş değeri değil)", async () => {
    const { service, prisma } = makeService(ROW);
    const out: any = await service.update("t1", { name: "Yeni Ad" }, "user-1");
    expect(prisma.office.update).toHaveBeenCalledTimes(1);
    expect(out.name).toBe("Yeni Ad"); // dönüş = güncellenmiş satır
  });

  it("update() yeni yasal alanları (vergiNo/kepAddress vb.) prisma.update'e ve audit'e taşır (secret değil → gerçek değer)", async () => {
    const { service, prisma, audit } = makeService(ROW);
    await service.update(
      "t1",
      { vergiNo: "1234567890", vergiDairesi: "Beşiktaş", mersisNo: "0000000000000001", kepAddress: "buro@hs01.kep.tr" },
      "user-1"
    );
    const updateArg = prisma.office.update.mock.calls[0][0];
    expect(updateArg.data.vergiNo).toBe("1234567890");
    expect(updateArg.data.kepAddress).toBe("buro@hs01.kep.tr");
    const auditArg = audit.log.mock.calls[0][0];
    expect(auditArg.newValues.vergiNo).toBe("1234567890"); // yasal alan secret değil → audit'te gerçek değer
    expect(auditArg.newValues.mersisNo).toBe("0000000000000001");
  });
});
