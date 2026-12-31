import { OfficeWorkPoolReader } from './work-pool/office-work-pool-reader.service';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "@/prisma/prisma.service";
import { Prisma, StaffType } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { withPublicLawyers } from "../lawyer/lawyer-public-projection";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { projectF01Office } from "./office-f01-projection";
import { assertMessagingSettingsManagerInTx } from "../work-scope-permission/finance-authority-protection";
import {
  encryptCredential,
  decryptCredential,
  isCredentialEncryptionConfigured,
} from "./office-credential-encryption.util";
import { OfficeWorkPoolMutationService } from "./work-pool/office-work-pool.mutation.service";
import {
  OFFICE_ESCALATION_FIELDS,
  OFFICE_ESCALATION_POOL_FIELDS,
  OFFICE_GREETING_FIELDS,
  OFFICE_IIK78_FIELDS,
  OFFICE_POA_EXPIRY_FIELDS,
  OFFICE_PROFILE_FIELDS,
  OFFICE_SMS_FIELDS,
  OFFICE_SMTP_FIELDS,
  UpdateEscalationSettingsDto,
  UpdateGreetingSettingsDto,
  UpdateIik78SettingsDto,
  UpdateOfficeDto,
  UpdatePoaExpirySettingsDto,
  UpdateSmsSettingsDto,
  UpdateSmtpSettingsDto,
  pickOfficeFields,
} from "./dto/office-settings.dto";
import {
  CreateOfficeBankAccountDto,
  UpdateOfficeBankAccountDto,
  isRealIbanValue,
  pickBankAccountFields,
} from "./dto/office-bank-account.dto";
import {
  OfficeWorkPoolTargetStates,
  OfficeWorkPoolUnknownMemberError,
  OfficeWorkPoolUnknownStateError,
  OFFICE_WORK_POOL_KINDS,
} from "./work-pool/office-work-pool.mutation-contract";

/** Banka hesabı yazmalarının denetim varlık türü (`OFFICE_SETTINGS` kardeşi; bkz. auditBankAccountWrite). */
const OFFICE_BANK_ACCOUNT_AUDIT_ENTITY = "OFFICE_BANK_ACCOUNT";

/** Banka hesabı IBAN ret mesajı (avukat güncellemesindeki sözleşmeyle aynı: boş / maskeli / null kabul edilmez). */
const BANK_IBAN_REJECT_MESSAGE =
  "IBAN için geçerli tam değer girin. Boş, boşluk, maskeli veya null değer kabul edilmez; değiştirmek istemiyorsanız alanı göndermeyin.";

@Injectable()
export class OfficeService {
  // GET /office gibi GENEL uçlarda asla düz-metin dönmemesi gereken secret alanlar.
  private static readonly SECRET_FIELDS: string[] = [
    "smtpPass",
    "smsApiKey",
    "smsApiSecret",
  ];

  /**
   * OFFICE-WR01-B02 AŞAMA 4 — havuz mutation primitive'i (§11.5.7 tek writer).
   *
   * BİLEREK ENJEKTE EDİLMEZ, burada KURULUR. Gerekçe: dual-write AŞAMA 4'te "her zaman açık"
   * olmak zorundadır (§9.3) — opsiyonel bir bağımlılık, sağlanmadığında sessizce yalnız legacy
   * yazan bir DE FACTO FEATURE FLAG olurdu ve flag'in kapalı olduğu her çağrı drift üretirdi.
   * `officeApproval` gibi opsiyonel bir yüzey DEĞİLDİR; aynı `PrismaService` üzerinde çalışır,
   * yeni bir DI kenarı ve yeni bir modül bağı gerektirmez.
   */
  private readonly workPoolMutation: OfficeWorkPoolMutationService;

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private readonly officeApproval?: OfficeApprovalService,
    private readonly pools: OfficeWorkPoolReader = OfficeWorkPoolReader.fromPrisma(prisma),
  ) {
    this.workPoolMutation = new OfficeWorkPoolMutationService(prisma);
  }

  // ACT-02: yazma anında fail-closed — anahtar yoksa "şifreli" iddiası yalan olur, sessizce
  // düz-metin kaydetmeyiz. Yalnız secret alanı GERÇEKTEN gönderildiğinde (dokunulan alan) çağrılır.
  private assertEncryptionConfigured(): void {
    if (!isCredentialEncryptionConfigured()) {
      throw new ServiceUnavailableException(
        "Kimlik bilgisi şifreleme anahtarı yapılandırılmamış (CREDENTIAL_ENCRYPTION_KEY)"
      );
    }
  }

  // Secret alanları maskele (düz-metin sızıntısını önler). Internal gönderim
  // yolları (getFullSmtpSettings/getFullSmsSettings) ham değeri okumaya devam eder.
  private redactOfficeSecrets<T extends Record<string, any>>(office: T): T {
    const masked: Record<string, any> = { ...office };
    for (const f of OfficeService.SECRET_FIELDS) {
      if (f in masked) masked[f] = masked[f] ? "********" : null;
    }
    return masked as T;
  }

  private async projectForActor<T extends Record<string, any>>(
    tenantId: string,
    office: T,
    actor?: { userId?: string; role?: string },
  ): Promise<Record<string, unknown>> {
    if (!actor?.userId || !this.officeApproval) {
      return this.redactOfficeSecrets(office);
    }
    const targetOfficeId = typeof office.id === 'string' ? office.id : undefined;
    const authorized = await this.officeApproval.isF01ActorAuthorized(
      actor.userId,
      tenantId,
      targetOfficeId,
    );
    return projectF01Office(
      office as Record<string, unknown> & {
        lawyers?: Record<string, unknown>[];
        bankAccounts?: Record<string, unknown>[];
      },
      authorized ? 'AUTHORIZED_S0_S1' : 'PUBLIC_S0_ONLY',
    ) as Record<string, unknown>;
  }

  // Büro bilgilerini GENEL uç için getir (secret'lar maskeli). getOrCreate
  // internal kullanım için saf (ham) kalır.
  async getPublicOffice(
    tenantId: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    // Existing internal callers without an actor context retain the previous
    // credential-masked contract; HTTP always supplies actor context below.
    return this.projectForActor(tenantId, office, actor);
  }

  /**
   * F-B01-04 — büro KİMLİĞİ (yalnız görünen ad), modül dışı tüketiciler için.
   *
   * `getOrCreate` HAM `Office` satırını döndürür: `smtpPass` / `smsApiKey` / `smsApiSecret`,
   * dört S2 referans dizisi (`escalation{Manager,Founder,TeamLead}LawyerIds`,
   * `poaExpiryRecipientLawyerIds`), `lawyers[]` (tckn, iban, uyapToken, email, phone) ve
   * `bankAccounts[]` (IBAN). Bugünkü modül-dışı çağıranların HEPSİ yalnız `office.name`
   * okuyup MÜVEKKİLE GİDEN bildirim/PDF token'ı üretiyor — yani ham satırın oraya kadar
   * taşınması gereksiz ve tek bir dikkatsiz `...office` yayılımı sızıntı üretir.
   *
   * Bu metot o yüzü daraltır: dönen nesne YALNIZ `name` taşır. Yetki sözleşmesi
   * DEĞİŞMEZ — çağıran zaten kendi tenant'ının bürosunu okuyordu; `getOrCreate`
   * semantiği (yoksa yarat) aynen korunur, sadece dışarı çıkan alan kümesi daralır.
   */
  async getOfficeIdentity(tenantId: string): Promise<{ name: string }> {
    const office = await this.getOrCreate(tenantId);
    return { name: office.name };
  }

  // Ayar değişikliğini AuditLog'a yaz: yalnız gönderilen alanların eski/yeni
  // değeri, secret'lar maskeli (AuditLog ikinci bir sızıntı kanalı olmasın).
  // audit.log hatayı içeride yutar → ayar güncellemesini bozmaz.
  private async logSettingsChange(
    tenantId: string,
    userId: string | undefined,
    section: string,
    before: Record<string, any>,
    data: Record<string, any>
  ) {
    const oldValues: Record<string, any> = {};
    const newValues: Record<string, any> = {};
    for (const k of Object.keys(data)) {
      const isSecret = OfficeService.SECRET_FIELDS.includes(k);
      oldValues[k] = isSecret ? (before?.[k] ? "********" : null) : before?.[k];
      newValues[k] = isSecret ? (data[k] ? "********" : null) : data[k];
    }
    await this.audit.log({
      tenantId,
      action: "UPDATE",
      entityType: "OFFICE_SETTINGS",
      entityId: before?.id,
      userId,
      description: `Büro ayarları güncellendi (${section})`,
      oldValues,
      newValues,
      metadata: { section },
    });
  }

  // Büro bilgilerini getir (yoksa oluştur)
  async getOrCreate(tenantId: string) {
    const read = () => this.prisma.office.findUnique({
      where: { tenantId },
      include: {
        bankAccounts: {
          orderBy: { isDefault: "desc" },
        },
        lawyers: {
          where: { isActive: true },
          orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        },
      },
    });
    let office = await read();

    if (!office) {
      // Tenant bilgisini al
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
      });

      // OFFICE-WR01-B02 AŞAMA 4 (§6.7): Office satırı ile üç knowledge-boundary anchor'ı AYNI
      // transaction'da doğar; biri olup diğeri OLAMAZ. Office tembel yaratıldığı için anchor
      // yalnız migration'da üretilemez — anchor'sız bir Office resolver tarafından
      // fail-closed `UNKNOWN/ANCHOR_MISSING` olarak okunur ve havuz mutasyonu reddedilir.
      //
      // knownFrom = Office.createdAt: büro O AN doğmuştur, öncesi hakkında bilgi GERÇEKTEN
      // yoktur — bu bir iddia icadı değil, ölçülen olgudur (§6.7 madde 2). provenance bu
      // yüzden TENANT_PROVISIONED'dır; LEGACY_CUTOVER_IMPORT (düz diziden ithal) burada
      // YANLIŞ olurdu, ithal edilen bir şey yoktur.
      office = await this.prisma.$transaction(async (tx) => {
        // Varsayılan büro oluştur
        const created = await tx.office.create({
          data: {
            tenantId,
            name: tenant?.name || "Hukuk Bürosu",
          },
          include: {
            bankAccounts: true,
            lawyers: {
              where: { isActive: true },
              orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
            },
          },
        });

        await tx.officeWorkPoolEpoch.createMany({
          data: OFFICE_WORK_POOL_KINDS.map((poolKind) => ({
            tenantId,
            poolKind,
            knownFrom: created.createdAt,
            provenance: "TENANT_PROVISIONED" as const,
          })),
          // @@unique([tenantId, poolKind]) üzerinde ON CONFLICT DO NOTHING — eşzamanlı iki
          // getOrCreate'te Office.tenantId @unique zaten birini eler; anchor tarafı da
          // sessizce tekilleşir (§6.7 madde 3).
          skipDuplicates: true,
        });

        // Yalnız anchor yazmak YETMEZ: `opStaffTypes` şema varsayılanı BOŞ DEĞİLDİR
        // (@default([MUHASEBE, ADLI_KATIP, SEKRETER])). Anchor'sız-üyeliksiz bir doğum,
        // legacy dizisi DOLU / üyelik tablosu BOŞ bir büro üretirdi ve resolver bunu
        // `RESOLVED / EMPTY` — yani "havuz gerçekten boştu" — diye YANLIŞ okurdu; §5.2'nin
        // gap Office için yasakladığı durumun aynısı. Üyelikler anchor'larla AYNI
        // transaction'da ve AYNI `createdAt` anında materyalize edilir.
        await this.workPoolMutation.materializeProvisioningSnapshot(tx, {
          tenantId,
          at: created.createdAt,
          legacyPools: created as unknown as Record<string, unknown>,
        });

        return created;
      }).catch(async (error: unknown) => {
        // Y-21: aynı anda gelen ilk okuma satırı önce açtı → onun satırı okunur; başka hata olduğu gibi yayılır.
        const opened = (error as { code?: string } | null)?.code === "P2002" ? await read() : null;
        if (!opened) throw error;
        return opened;
      });
    }

    // P01: nested `lawyers` credential alanlari public yanittan CIKARILIR.
    return withPublicLawyers(office);
  }

  // Büro bilgilerini güncelle
  async update(
    tenantId: string,
    body: UpdateOfficeDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    // Yazma sınırı: yalnız büro PROFİL alanları (kimlik bilgisi / kiracı / havuz sütunları YOK).
    const data = pickOfficeFields(body, OFFICE_PROFILE_FIELDS);

    const updated = await this.prisma.office.update({
      where: { id: office.id },
      data,
      include: {
        bankAccounts: {
          orderBy: { isDefault: "desc" },
        },
        lawyers: {
          where: { isActive: true },
          orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        },
      },
    });
    await this.logSettingsChange(tenantId, userId, "OFFICE", office, data);
    // P01: nested `lawyers` credential alanlari public yanittan CIKARILIR.
    return this.projectForActor(tenantId, withPublicLawyers(updated), actor);
  }

  /**
   * OFFICE-BANK-ACCOUNT — varsayılan hesabı yazan TÜM yolların (ekle / güncelle) ortak eşzamanlılık kuralı.
   *
   * ÖLÇÜLEN: "önce diğerlerini kaldır, sonra yaz" iki ayrı ifadeydi; iki eşzamanlı çağrı birbirinin
   * temizliğini görmeden yazıp İKİ varsayılan bırakıyordu (ekleme 10/10, güncelleme 10/10). Düz
   * `$transaction` (READ COMMITTED) bunu KAPATMIYOR (10/10). Büro satırı kilidi kapatıyor (0/10):
   * `Office.tenantId @unique` olduğundan tenant başına TAM BİR satır vardır — doğal serialization noktası;
   * emsal: office-work-pool.mutation.service.ts (işlemin İLK ifadesi `SELECT … FROM "Office" … FOR UPDATE`).
   * Şema / göç değişmez; ikinci çağrı hata almaz, sıraya girer.
   *
   * @remarks Çağrıldığı yerler: addBankAccount · updateBankAccount · deleteBankAccount (POST /office/bank-accounts,
   * PUT / DELETE /office/bank-accounts/:id). deleteBankAccount varsayılan YAZMAZ (silme varsayılanı devretmez —
   * bugünkü davranış); büro kilidine yalnız banka yazmalarının sıralanması ve silme + denetimin tek işlemde olması için girer.
   */
  private async withOfficeBankLock<T>(
    officeId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Office" WHERE "id" = ${officeId} FOR UPDATE`;
      return fn(tx);
    });
  }

  /** Banka hesabı yanıtı: yetkili aktöre kimlik + varsayılan bilgisi + MASKELİ IBAN (bkz. office-f01-projection). */
  private async projectBankAccount(
    tenantId: string,
    officeId: string,
    account: Record<string, unknown>,
    actor?: { userId?: string; role?: string },
  ) {
    const projected = await this.projectForActor(tenantId, { id: officeId, bankAccounts: [account] }, actor);
    const bankAccounts = projected.bankAccounts as Record<string, unknown>[] | undefined;
    return bankAccounts?.[0] ?? projected;
  }

  /**
   * Banka hesabı yazmalarının denetim kaydı — B11 (`LAWYER_PRIVILEGE_CHANGED`) ile AYNI onaylı desen:
   *  - mutasyonla AYNI transaction'da `logInTransaction` (hata YUTMAZ → audit yazılamazsa mutasyon GERİ ALINIR);
   *  - metadata YALNIZ ALAN ADLARIDIR: IBAN, banka adı, şube, hesap sahibi, `isDefault` değeri, eski/yeni değer,
   *    istek gövdesi ve türev sayılar (matris S3: türev / özet değer de sınıfı korur) KOPYALANMAZ;
   *  - hedef kayıt `entityId` (OFF-INV-08 "target resource"); serbest metin (`description`) YOK.
   * Yeni audit politikası İCAT EDİLMEDİ: eylem adları şemadaki CREATE / UPDATE / DELETE, `OFFICE_SETTINGS` kardeşi.
   *
   * @remarks Çağrıldığı yerler: addBankAccount · updateBankAccount · deleteBankAccount.
   */
  private async auditBankAccountWrite(
    tx: Prisma.TransactionClient,
    tenantId: string,
    action: "CREATE" | "UPDATE" | "DELETE",
    accountId: string,
    changedFields: string[] | null,
    actor?: { userId?: string; role?: string },
  ): Promise<void> {
    await this.audit.logInTransaction(tx, {
      tenantId,
      action,
      entityType: OFFICE_BANK_ACCOUNT_AUDIT_ENTITY,
      entityId: accountId,
      userId: actor?.userId,
      actorType: actor?.userId ? "USER" : "SYSTEM",
      ...(changedFields ? { metadata: { changedFields } } : {}),
    });
  }

  // Banka hesabı ekle
  async addBankAccount(
    tenantId: string,
    data: CreateOfficeBankAccountDto,
    actor?: { userId?: string; role?: string },
  ) {
    // HTTP dışı çağıranlar da aynı çalışma zamanı sözleşmesine uyar (gövde yayılımı YOK, IBAN kapısı).
    const fields = pickBankAccountFields(data as unknown as Record<string, unknown>);
    if (!isRealIbanValue(fields.iban)) throw new BadRequestException(BANK_IBAN_REJECT_MESSAGE);
    if (typeof fields.bankName !== "string") throw new BadRequestException("Banka adı zorunludur.");

    const office = await this.getOrCreate(tenantId);

    const created = await this.withOfficeBankLock(office.id, async (tx) => {
      // Eğer varsayılan olarak işaretlendiyse, diğerlerini kaldır (kilit altında → tek varsayılan kalır)
      if (fields.isDefault === true) {
        await tx.officeBankAccount.updateMany({
          where: { officeId: office.id },
          data: { isDefault: false },
        });
      }
      const row = await tx.officeBankAccount.create({
        // `officeId` her zaman sunucudan; alan haritası dışındaki hiçbir anahtar buraya ulaşamaz.
        data: { officeId: office.id, ...(fields as { bankName: string; iban: string }) },
      });
      // Oluşturmada gönderilen alanların ADLARI (değerleri değil).
      await this.auditBankAccountWrite(tx, tenantId, "CREATE", row.id, Object.keys(fields), actor);
      return row;
    });
    return this.projectBankAccount(tenantId, office.id, created, actor);
  }

  // Banka hesabı güncelle
  async updateBankAccount(
    tenantId: string,
    accountId: string,
    data: UpdateOfficeBankAccountDto,
    actor?: { userId?: string; role?: string },
  ) {
    const fields = pickBankAccountFields(data as unknown as Record<string, unknown>);
    if (fields.iban !== undefined && !isRealIbanValue(fields.iban)) throw new BadRequestException(BANK_IBAN_REJECT_MESSAGE);

    const office = await this.getOrCreate(tenantId);

    const updated = await this.withOfficeBankLock(office.id, async (tx) => {
      // Hesabın bu büroya ait olduğunu kilit ALTINDA kontrol et
      const account = await tx.officeBankAccount.findFirst({
        where: { id: accountId, officeId: office.id },
      });

      if (!account) {
        throw new NotFoundException("Banka hesabı bulunamadı");
      }

      // Gerçekten DEĞİŞEN alanların adları (kayıtlı değerle karşılaştırma yalnız bellekte; hiçbir değer günlüğe girmez).
      const changedFields = Object.keys(fields).filter(
        (key) => (account as Record<string, unknown>)[key] !== fields[key],
      );

      // Eğer varsayılan olarak işaretlendiyse, diğerlerini kaldır
      if (fields.isDefault === true) {
        const cleared = await tx.officeBankAccount.updateMany({
          where: { officeId: office.id, id: { not: accountId } },
          data: { isDefault: false },
        });
        // Başka hesabın varsayılanı kalktıysa varsayılan durumu değişmiştir (hedef zaten varsayılan olsa bile).
        if (cleared.count > 0 && !changedFields.includes("isDefault")) changedFields.push("isDefault");
      }

      // Gönderilmeyen alan (undefined) YAZILMAZ: değişmeyen hassas alanlar (şube, hesap sahibi, IBAN) korunur.
      const row = await tx.officeBankAccount.update({
        where: { id: accountId },
        data: fields,
      });
      // B11: gerçek değişiklik yoksa audit YOK (no-op kayıt üretilmez).
      if (changedFields.length > 0) {
        await this.auditBankAccountWrite(tx, tenantId, "UPDATE", accountId, changedFields, actor);
      }
      return row;
    });
    return this.projectBankAccount(tenantId, office.id, updated, actor);
  }

  // Banka hesabı sil
  async deleteBankAccount(
    tenantId: string,
    accountId: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);

    // Aynı büro kilidi: tüm banka yazmaları büro başına sıraya girer; sahiplik kontrolü + silme + audit TEK işlemde.
    const deleted = await this.withOfficeBankLock(office.id, async (tx) => {
      const account = await tx.officeBankAccount.findFirst({
        where: { id: accountId, officeId: office.id },
      });

      if (!account) {
        throw new NotFoundException("Banka hesabı bulunamadı");
      }

      const row = await tx.officeBankAccount.delete({
        where: { id: accountId },
      });
      // Silmede alan adı listesi yoktur: eylem (DELETE) + hedef kimlik yeterlidir; silinen değerler KOPYALANMAZ.
      await this.auditBankAccountWrite(tx, tenantId, "DELETE", accountId, null, actor);
      return row;
    });
    return this.projectBankAccount(tenantId, office.id, deleted, actor);
  }

  // SMTP ayarlarını güncelle
  async updateSmtpSettings(
    tenantId: string,
    body: UpdateSmtpSettingsDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    const data = pickOfficeFields(body, OFFICE_SMTP_FIELDS);

    // ACT-02: yeni parola gönderildiyse at-rest şifrele (boş string/undefined dokunulmaz sayılır).
    const toPersist = { ...data };
    if (toPersist.smtpPass) {
      this.assertEncryptionConfigured();
      toPersist.smtpPass = encryptCredential(toPersist.smtpPass);
    }

    // S39 (owner 31.12.2026): mali iletinin yönünü yalnız mali yetki sahibi değiştirir.
    const updated = await this.prisma.$transaction(async (tx) => {
      await assertMessagingSettingsManagerInTx(tx, tenantId, actor?.userId ?? userId);
      return tx.office.update({ where: { id: office.id }, data: toPersist });
    });
    await this.logSettingsChange(tenantId, userId, "SMTP", office, data);
    return this.projectForActor(tenantId, updated, actor);
  }

  // SMTP ayarlarını getir
  async getSmtpSettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      smtpHost: office.smtpHost,
      smtpPort: office.smtpPort,
      smtpUser: office.smtpUser,
      smtpPass: office.smtpPass ? "********" : null, // Şifreyi gizle
      smtpSecure: office.smtpSecure,
      smtpFromName: office.smtpFromName,
      smtpFromEmail: office.smtpFromEmail,
    };
  }

  // SMS ayarlarını güncelle
  async updateSmsSettings(
    tenantId: string,
    body: UpdateSmsSettingsDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    const data = pickOfficeFields(body, OFFICE_SMS_FIELDS);

    // ACT-02: yeni API key/secret gönderildiyse at-rest şifrele.
    const toPersist = { ...data };
    if (toPersist.smsApiKey || toPersist.smsApiSecret) {
      this.assertEncryptionConfigured();
      if (toPersist.smsApiKey) toPersist.smsApiKey = encryptCredential(toPersist.smsApiKey);
      if (toPersist.smsApiSecret) toPersist.smsApiSecret = encryptCredential(toPersist.smsApiSecret);
    }

    // S39 (owner 31.12.2026): mali iletinin yönünü yalnız mali yetki sahibi değiştirir.
    const updated = await this.prisma.$transaction(async (tx) => {
      await assertMessagingSettingsManagerInTx(tx, tenantId, actor?.userId ?? userId);
      return tx.office.update({ where: { id: office.id }, data: toPersist });
    });
    await this.logSettingsChange(tenantId, userId, "SMS", office, data);
    return this.projectForActor(tenantId, updated, actor);
  }

  // Tam SMTP ayarlarını getir (e-posta gönderimi için - internal)
  async getFullSmtpSettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      smtpHost: office.smtpHost,
      smtpPort: office.smtpPort,
      smtpUser: office.smtpUser,
      smtpPass: office.smtpPass ? decryptCredential(office.smtpPass) : office.smtpPass,
      smtpSecure: office.smtpSecure,
      smtpFromName: office.smtpFromName,
      smtpFromEmail: office.smtpFromEmail,
    };
  }

  // SMS ayarlarını getir
  async getSmsSettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      smsProvider: office.smsProvider,
      smsApiKey: office.smsApiKey ? "********" : null,
      smsApiSecret: office.smsApiSecret ? "********" : null,
      smsSender: office.smsSender,
    };
  }

  // Tam SMS ayarlarını getir (SMS gönderimi için - internal)
  async getFullSmsSettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      smsProvider: office.smsProvider,
      smsApiKey: office.smsApiKey ? decryptCredential(office.smsApiKey) : office.smsApiKey,
      smsApiSecret: office.smsApiSecret ? decryptCredential(office.smsApiSecret) : office.smsApiSecret,
      smsSender: office.smsSender,
    };
  }

  // Otomatik tebrik ayarlarını getir
  async getGreetingSettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      autoGreetingEnabled: office.autoGreetingEnabled ?? true,
      autoGreetingTime: office.autoGreetingTime || "09:00",
    };
  }

  // Otomatik tebrik ayarlarını güncelle
  async updateGreetingSettings(
    tenantId: string,
    body: UpdateGreetingSettingsDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    const data = pickOfficeFields(body, OFFICE_GREETING_FIELDS);

    const updated = await this.prisma.office.update({
      where: { id: office.id },
      data,
    });
    await this.logSettingsChange(tenantId, userId, "GREETING", office, data);
    return this.projectForActor(tenantId, updated, actor);
  }

  // İİK 78 ayarlarını getir. YALNIZ SAKLANIR (F03-D2, owner kararı K6-b, 25.11.2026): hiçbir hesapta tüketilmez; dosya pasiflik hesabı yasal 1 yıldır ve bu ayarla değişmez.
  async getIik78Settings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      inactivityThresholdDays: office.inactivityThresholdDays ?? 365,
      inactivityWarningDays: office.inactivityWarningDays ?? 60,
    };
  }

  // İİK 78 ayarlarını güncelle. YALNIZ SAKLANIR (F03-D2, owner kararı K6-b, 25.11.2026): hiçbir hesapta tüketilmez; dosya pasiflik hesabı yasal 1 yıldır ve bu ayarla değişmez.
  async updateIik78Settings(
    tenantId: string,
    body: UpdateIik78SettingsDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    const data = pickOfficeFields(body, OFFICE_IIK78_FIELDS);

    const updated = await this.prisma.office.update({
      where: { id: office.id },
      data,
    });
    await this.logSettingsChange(tenantId, userId, "IIK78", office, data);
    return this.projectForActor(tenantId, updated, actor);
  }

  // ACT-07: Vekalet Süresi Uyarısı büro-geneli ayarlarını getir (E-POSTA-ONLY kapsam; SMS/kanal
  // genişletmesi OWN-20'nin ayrı owner kararı — burada YOK). Motor poa-expiry-delivery.service.ts okur.
  async getPoaExpirySettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    return {
      poaExpiryNotificationEnabled: office.poaExpiryNotificationEnabled ?? true,
      poaExpiryThresholdDays: office.poaExpiryThresholdDays ?? 30,
      poaExpiryRecipientLawyerIds: office.poaExpiryRecipientLawyerIds ?? [],
    };
  }

  // ACT-07: Vekalet Süresi Uyarısı büro-geneli ayarlarını güncelle
  async updatePoaExpirySettings(
    tenantId: string,
    body: UpdatePoaExpirySettingsDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    const data = pickOfficeFields(body, OFFICE_POA_EXPIRY_FIELDS);

    // Alıcılar Office üzerinde kalır. Kişisel seçimler ayrılış ile aynı kilitte doğrulanır.
    const updated = body.poaExpiryRecipientLawyerIds?.length
      ? (await this.workPoolMutation.applyTargetState({
          tenantId, actorUserId: userId,
          source: { mode: "EXPLICIT", targetStates: {}, reselectionFingerprint: body.reselectionFingerprint },
          legacyPassthrough: data,
        })).office
      : await this.prisma.office.update({ where: { id: office.id }, data });
    await this.logSettingsChange(tenantId, userId, "POA_EXPIRY", office, data);
    return this.projectForActor(tenantId, updated, actor);
  }

  // Görev & Eskalasyon ayarlarını getir (büro-geneli politika; motor PR-3b okur)
  async getEscalationSettings(tenantId: string) {
    const office = await this.getOrCreate(tenantId);
    const at = new Date();
    const [escalationManagerLawyerIds, escalationFounderLawyerIds, opStaffTypes] = await Promise.all([
      this.pools.lawyers(tenantId, "ESCALATION_MANAGER", office.escalationManagerLawyerIds, at),
      this.pools.lawyers(tenantId, "ESCALATION_FOUNDER", office.escalationFounderLawyerIds, at),
      this.pools.staffTypes(tenantId, office.opStaffTypes, at),
    ]);
    return {
      escalationManagerLawyerIds,
      escalationFounderLawyerIds,
      opReminderDays: office.opReminderDays,
      opFounderDays: office.opFounderDays,
      opRepeatMonths: office.opRepeatMonths,
      opEmailEnabled: office.opEmailEnabled,
      opSmsEnabled: office.opSmsEnabled,
      opStaffTypes, // L1 alıcı personel türleri
      // D-G5: dosya görevi (case-task) owner-first eskalasyon ayarları (operasyonelden AYRI)
      escalationTeamLeadLawyerIds: office.escalationTeamLeadLawyerIds,
      caseTaskOwnerDays: office.caseTaskOwnerDays,
      caseTaskTeamLeadDays: office.caseTaskTeamLeadDays,
      caseTaskManagerDays: office.caseTaskManagerDays,
    };
  }

  async updateEscalationSettings(
    tenantId: string,
    body: UpdateEscalationSettingsDto,
    userId?: string,
    actor?: { userId?: string; role?: string },
  ) {
    const office = await this.getOrCreate(tenantId);
    const data = pickOfficeFields(body, OFFICE_ESCALATION_FIELDS);

    // ── OFFICE-WR01-B02 AŞAMA 4 — DUAL-WRITE (§9.2 AŞAMA 4, §9.4) ────────────────────────
    // Üç havuzda legacy dizi ve dönemsel üyelik aynı işlemde güncellenir. Ayrılış
    // sonrasında gereken 409 yanıtındaki doğrulama değeri yalnız primitive'e gider.
    // Office alan haritasına, kayıtlı ayarlara ve ayar değişikliği günlüğüne girmez.
    //
    // Bu servis AYRICA transaction AÇMAZ (§11.5.7 madde 1): kilit alma, effectiveAt üretimi,
    // fark hesabı ve iki yazma primitive'in içindedir. İç içe transaction, Office kilidinin
    // transaction'ın İLK DB ifadesi olduğu garantisini bozardı.
    const { escalationManagerLawyerIds, escalationFounderLawyerIds, opStaffTypes } = data as {
      escalationManagerLawyerIds?: string[];
      escalationFounderLawyerIds?: string[];
      opStaffTypes?: StaffType[];
    };
    // Havuz DIŞI eskalasyon alanları (harita - havuz alanları); havuz kolonları buradan GEÇEMEZ.
    const rest = pickOfficeFields(
      data,
      OFFICE_ESCALATION_FIELDS.filter(
        (field) => !(OFFICE_ESCALATION_POOL_FIELDS as readonly string[]).includes(field),
      ),
    );

    // `undefined` = UNCHANGED. Gövdede olmayan bir havuz "boş hedef" SAYILMAZ — bu, allowlist
    // projeksiyonu + tam-form POST vakasının (§11.4, PR-1.5) mutation tarafındaki eşdeğeri
    // olurdu ve gönderilmeyen havuzu SESSİZCE SİLERDİ.
    const targetStates: {
      -readonly [K in keyof OfficeWorkPoolTargetStates]: OfficeWorkPoolTargetStates[K];
    } = {};
    if (escalationManagerLawyerIds !== undefined) {
      targetStates.ESCALATION_MANAGER = escalationManagerLawyerIds;
    }
    if (escalationFounderLawyerIds !== undefined) {
      targetStates.ESCALATION_FOUNDER = escalationFounderLawyerIds;
    }
    if (opStaffTypes !== undefined) {
      targetStates.OP_STAFF_TYPE = opStaffTypes;
    }

    let updated: Record<string, unknown>;
    try {
      const result = await this.workPoolMutation.applyTargetState({
        tenantId,
        source: { mode: "EXPLICIT", targetStates, reselectionFingerprint: body.reselectionFingerprint },
        actorUserId: userId,
        // Havuz DIŞI eskalasyon alanları AYNI transaction'da yazılır; havuz kolonları buradan
        // GEÇEMEZ (primitive fail-closed reddeder).
        legacyPassthrough: rest as Record<string, unknown>,
      });
      updated = result.office;
    } catch (e) {
      throw this.toEscalationHttpError(e);
    }

    await this.logSettingsChange(tenantId, userId, "ESCALATION", office, data);
    return this.projectForActor(tenantId, updated, actor);
  }

  /**
   * B02 domain hatalarının HTTP karşılığı.
   *
   * İkisi de AŞAMA 1-2/4 ile gelen YAPISAL sıkılaştırmalardır ve bugünkü sessiz kabulün
   * yerine açık hata koyar:
   *  - `UNKNOWN` durum (anchor yok) → `503`: bu bir istek hatası değil, veri bütünlüğü
   *    eksiğidir; catch-up aracı çalıştırılana kadar yazma güvenli DEĞİLDİR (§5.2, rollout
   *    runbook adım 5). "Boş havuz" sayıp devam etmek üyelikleri sessizce revoke ederdi.
   *  - Tenant'ta olmayan üye → `400`: composite FK `Lawyer(id, tenantId)` (§6.2) bunu DB
   *    düzeyinde zaten reddeder; ham `23503` yerine okunur bir istemci hatası döndürülür.
   * Diğer her hata olduğu gibi yükselir (davranış değişikliği yok).
   */
  private toEscalationHttpError(error: unknown): unknown {
    if (error instanceof OfficeWorkPoolUnknownStateError) {
      return new ServiceUnavailableException(
        "Büro havuz geçmişi kaydı eksik; eskalasyon ayarları şu anda güvenle güncellenemiyor.",
      );
    }
    if (error instanceof OfficeWorkPoolUnknownMemberError) {
      return new BadRequestException(
        "Seçilen avukatlardan biri bu büroya ait değil veya artık mevcut değil.",
      );
    }
    return error;
  }
}
