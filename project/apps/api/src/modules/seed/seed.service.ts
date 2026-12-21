import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ClientService, type ClientMutationActorContext } from '../client/client.service';
import { StaffService } from '../staff/staff.service';
import { LawyerService } from '../lawyer/lawyer.service';
import { assertCreateIdentityChecksum } from '../client/client-identity-checksum.util';
import { PUBLIC_INSTITUTIONS_DATA } from '../public-institution/public-institution-seed';
import { EXTENDED_INSTITUTIONS_DATA } from '../public-institution/public-institution-seed-extended';
import { SAVCILIK_DATA } from '../public-institution/public-institution-seed-savcilik';
import { ALL_BELEDIYE_DATA } from '../public-institution/public-institution-seed-belediye';
import { ALL_BELEDIYE_DATA_2 } from '../public-institution/public-institution-seed-belediye-2';
import { UYAP_ICRA_ALL_DATA } from '../public-institution/uyap-icra-all';
import { HASTANE_DATA } from '../public-institution/public-institution-seed-hastane';
import { KAMU_HASTANE_DATA } from '../public-institution/public-institution-seed-hastane-2';
import { DEVLET_HASTANE_DATA } from '../public-institution/public-institution-seed-hastane-3';
import { MAHKEME_DATA } from '../public-institution/public-institution-seed-mahkeme';
import { seedLookupCatalog } from '../lookup/lookup-seed';

@Injectable()
export class SeedService {
  private readonly logger = new Logger(SeedService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private clientService: ClientService,
    // P5-B02 (OFFICE-P5-SECURITY-COMPLETION-R01): staff/lawyer seed'i artık kanonik
    // servislerden yazar. TS-opsiyonel bırakılmasının tek nedeni mevcut spec'lerin
    // 3-parametreli kurulumunu kırmamaktır; Nest DI üretimde her zaman enjekte eder.
    private staffService?: StaffService,
    private lawyerService?: LawyerService,
  ) {}

  /**
   * OWN-13 I02-R3 (owner D04): seedAll CLIENT üretimini de içerir (aşağıda `clients` adımı) →
   * yetki `office`/`bankAccounts` gibi HİÇBİR yan etkiden ÖNCE, en başta kontrol edilir. Diğer
   * (CLIENT-dışı) seed adımları bu kapıdan ETKİLENMEZ — yalnız authentication + runtime
   * closure (A/B) onlara uygulanır, yeni bir capability modeli İCAT EDİLMEZ.
   */
  async seedAll(tenantId: string, actor: ClientMutationActorContext, requestId: string = randomUUID()) {
    await this.clientService.assertCanRunElevatedClientBulkOperation(tenantId, actor);
    this.logger.log('Tüm seed verileri oluşturuluyor...');
    // C1-B03 (F-SEED-05/06) — atomiklik modeli KANITLA seçildi: RESUMABLE/IDEMPOTENT STAGES.
    // Kanıt: (1) her adım kendi içinde idempotent (exists→skip / upsert / servis dedup);
    // (2) owner D07 satır-bazlı devamı RATIFIYE eder → all-or-nothing tek büyük transaction
    // bu sözleşmeyle çelişir; (3) adımlar arası veri bağımlılığı var (cases→clients/debtors,
    // publicInstitutionDebtors→publicInstitutions) → adım hatasında zincir DURUR, tamamlanan
    // adımların sonuçları ve çalışmayan adımlar AÇIKÇA raporlanır. Yeniden çalıştırma
    // idempotency sayesinde kaldığı yerden tamamlar. Yetki hatası ESKİSİ GİBİ throw eder
    // (403 yutulmaz); yalnız adım-yürütme hatası yapılandırılmış sonuç döner.
    const steps: Array<[string, () => Promise<any>]> = [
      ['office', () => this.seedOffice(tenantId)],
      ['bankAccounts', () => this.seedBankAccounts(tenantId)],
      ['lookups', () => this.seedLookups(tenantId)],
      // AK-2: avukat oluşturma audit'i seed'i başlatan kullanıcıya bağlanır (yalnız atıf; yetki değil).
      ['lawyers', () => this.seedLawyers(tenantId, { userId: actor.userId || undefined })],
      ['staff', () => this.seedStaff(tenantId, actor, requestId)],
      ['clients', () => this.seedClients(tenantId, actor)],
      ['debtors', () => this.seedDebtors(tenantId)],
      ['executionOffices', () => this.seedExecutionOffices(tenantId)],
      ['cases', () => this.seedCases(tenantId)],
      ['publicInstitutions', () => this.seedPublicInstitutions()],
      ['publicInstitutionDebtors', () => this.seedPublicInstitutionDebtors(tenantId)],
    ];
    const results: Record<string, any> = {};
    for (let i = 0; i < steps.length; i++) {
      const [name, run] = steps[i];
      try {
        results[name] = await run();
      } catch (e: any) {
        this.logger.error(`Seed adımı başarısız: ${name} - ${e?.message}`);
        return {
          success: false,
          message: `Seed '${name}' adımında durdu: ${e?.message}`,
          results,
          failedStep: name,
          notRun: steps.slice(i + 1).map(([n]) => n),
        };
      }
    }
    return { success: true, message: 'Tüm veriler oluşturuldu', results };
  }

  async getDataStatus(tenantId: string) {
    const [lawyers, clients, debtors, cases, offices, staff, lookups] = await Promise.all([
      this.prisma.lawyer.count({ where: { tenantId } }),
      this.prisma.client.count({ where: { tenantId } }),
      this.prisma.debtor.count({ where: { tenantId } }),
      this.prisma.case.count({ where: { tenantId } }),
      this.prisma.executionOffice.count({ where: { tenantId } }),
      this.prisma.staffMember.count({ where: { tenantId } }),
      this.prisma.lookupTakipTuru.count({ where: { tenantId } }),
    ]);
    return { lawyers, clients, debtors, cases, offices, staff, lookups };
  }

  /**
   * Lookup'ları kanonik katalogdan (lookup-catalog.ts) idempotent upsert eder.
   * Eski drifted inline listeler (8 takip türü + 0 mahiyet) KALDIRILDI; tek kaynak artık
   * lookup-catalog.ts. Veri/prosedür için bkz. lookup-seed.ts (seedLookupCatalog).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - SeedController.seedLookups() → POST /seed/lookups (in-app, JwtAuthGuard, kendi tenant'ı)
   * - SeedService.seedAll() → POST /seed/all
   * </remarks>
   */
  async seedLookups(tenantId: string) {
    const detail = await seedLookupCatalog(this.prisma, tenantId);
    const created =
      detail.takipTuru + detail.mahiyet + detail.asama + detail.risk + detail.durumEtiketi;
    return { created, message: `${created} lookup kaydı (kanonik katalog) upsert edildi`, detail };
  }


  async seedOffice(tenantId: string) {
    const exists = await this.prisma.office.findFirst({ where: { tenantId } });
    if (exists) {
      // Mevcut ofisi güncelle
      await this.prisma.office.update({
        where: { id: exists.id },
        data: {
          name: exists.name || 'Demo Hukuk Bürosu',
          address: exists.address || 'Levent Mah. Büyükdere Cad. No:123 Kat:5',
          city: exists.city || 'İstanbul',
          district: exists.district || 'Beşiktaş',
          phone: exists.phone || '0212 123 45 67',
          email: exists.email || 'info@demohukuk.com',
          barAssociation: exists.barAssociation || 'İstanbul Barosu',
        },
      });
      return { created: 0, updated: 1, message: 'Büro bilgileri güncellendi' };
    }
    await this.prisma.office.create({
      data: {
        tenantId,
        name: 'Demo Hukuk Bürosu',
        address: 'Levent Mah. Büyükdere Cad. No:123 Kat:5',
        city: 'İstanbul',
        district: 'Beşiktaş',
        phone: '0212 123 45 67',
        email: 'info@demohukuk.com',
        barAssociation: 'İstanbul Barosu',
      },
    });
    return { created: 1, message: 'Büro bilgileri oluşturuldu' };
  }

  async seedBankAccounts(tenantId: string) {
    const office = await this.prisma.office.findFirst({ where: { tenantId } });
    if (!office) return { created: 0, message: 'Önce büro bilgisi oluşturun' };

    const accounts = [
      { bankName: 'Ziraat Bankası', branchName: 'Levent Şubesi', iban: 'TR12 0001 0012 3456 7890 1234 56', accountName: 'Demo Hukuk Bürosu', isDefault: true },
      { bankName: 'İş Bankası', branchName: 'Beşiktaş Şubesi', iban: 'TR98 0006 4000 0011 2345 6789 01', accountName: 'Demo Hukuk Bürosu', isDefault: false },
      { bankName: 'Garanti BBVA', branchName: 'Mecidiyeköy Şubesi', iban: 'TR33 0006 2000 1234 0006 2987 65', accountName: 'Demo Hukuk Bürosu', isDefault: false },
    ];
    let created = 0;
    for (const acc of accounts) {
      const exists = await this.prisma.officeBankAccount.findFirst({ where: { officeId: office.id, iban: acc.iban } });
      if (!exists) {
        await this.prisma.officeBankAccount.create({ data: { officeId: office.id, ...acc } });
        created++;
      }
    }
    return { created, message: `${created} banka hesabı oluşturuldu` };
  }

  /**
   * P5-B02 (OFFICE-P5-SECURITY-COMPLETION-R01): doğrudan `prisma.lawyer.create(... as any)`
   * KALDIRILDI — kayıtlar kanonik LawyerService.create üzerinden yazılır; duplicate guard
   * (barNumber/TCKN/ad-soyad → mevcut döndür + gerekirse reactivate) ve office bağlama tek
   * merkezden uygulanır, ikinci bir dedup otoritesi İCAT EDİLMEZ (seedClients / OWN-13 D04
   * emsali). İdempotency korunur: mevcut satır `_existingReturned` ile döner, created SAYILMAZ.
   */
  async seedLawyers(tenantId: string, attribution?: { userId?: string }) {
    const lawyers = [
      { name: 'Mehmet', surname: 'Yılmaz', barNumber: '12345', barCity: 'İstanbul', email: 'mehmet@hukuk.com', phone: '05321234567', title: 'Av.', role: 'PARTNER' },
      { name: 'Ayşe', surname: 'Kaya', barNumber: '12346', barCity: 'İstanbul', email: 'ayse@hukuk.com', phone: '05321234568', title: 'Av.', role: 'PARTNER' },
      { name: 'Ali', surname: 'Demir', barNumber: '12347', barCity: 'İstanbul', email: 'ali@hukuk.com', phone: '05321234569', title: 'Av.', role: 'EMPLOYEE' },
      { name: 'Zeynep', surname: 'Çelik', barNumber: '12348', barCity: 'Ankara', email: 'zeynep@hukuk.com', phone: '05321234570', title: 'Av.', role: 'EMPLOYEE' },
      { name: 'Mustafa', surname: 'Öztürk', barNumber: '12349', barCity: 'İzmir', email: 'mustafa@hukuk.com', phone: '05321234571', title: 'Av.', role: 'EMPLOYEE' },
      { name: 'Fatma', surname: 'Şahin', barNumber: '12350', barCity: 'İstanbul', email: 'fatma@hukuk.com', phone: '05321234572', title: 'Av.', role: 'EMPLOYEE' },
      { name: 'Hasan', surname: 'Yıldız', barNumber: '12351', barCity: 'İstanbul', email: 'hasan@hukuk.com', phone: '05321234573', title: 'Stj. Av.', role: 'INTERN' },
      { name: 'Elif', surname: 'Arslan', barNumber: '12352', barCity: 'İstanbul', email: 'elif@hukuk.com', phone: '05321234574', title: 'Stj. Av.', role: 'INTERN' },
      { name: 'Emre', surname: 'Koç', barNumber: '12353', barCity: 'Bursa', email: 'emre@hukuk.com', phone: '05321234575', title: 'Av.', role: 'EMPLOYEE' },
      { name: 'Selin', surname: 'Aydın', barNumber: '12354', barCity: 'İstanbul', email: 'selin@hukuk.com', phone: '05321234576', title: 'Av.', role: 'EMPLOYEE' },
    ];
    let created = 0;
    let existing = 0;
    for (const l of lawyers) {
      // AK-2: `attribution` YALNIZ LAWYER_CREATE audit atfıdır, yetki aktörü geçilmez. Seed
      // satırlarında ayrıcalıklı değer yok — `role: 'PARTNER'` eski LawyerRole'dür, rütbe DEĞİL.
      const res: any = await this.lawyerService!.create(tenantId, l as any, undefined, attribution);
      if (res?._existingReturned) existing++;
      else created++;
    }
    return { created, existing, message: `${created} avukat oluşturuldu (${existing} mevcut)` };
  }

  /**
   * P5-B02 (OFFICE-P5-SECURITY-COMPLETION-R01): doğrudan `prisma.staffMember.create(... as any)`
   * KALDIRILDI — kayıtlar kanonik StaffService.create üzerinden yazılır: kesin kimlik
   * (TCKN/e-posta) eşleşmesi mevcut satırı döndürür (gerekirse reactivate), yalnız ad-soyad
   * eşleşmesi 409 SIMILAR_NAME_REVIEW üretir. Seed insan kararı VEREMEZ: review çıkan satır
   * `forceCreate` ile GEÇİLMEZ, atlanır ve `skippedForReview` ile açıkça raporlanır.
   * O-5 (owner 05.11.2026): kimlik eşleşmesi PASİF kartta ise create yazım yapmadan
   * 409 STAFF_REACTIVATION_REVIEW döner — yeniden etkinleştirme de insan kararıdır; satır atlanır
   * ve `skippedForReactivationReview` ile ayrıca raporlanır (pasif kart seed ile AÇILMAZ).
   * Satır-bazlı devam korunur (D07 emsali); review-dışı hatalar YUTULMAZ.
   */
  async seedStaff(tenantId: string, actor: ClientMutationActorContext, requestId: string = randomUUID()) {
    const staff = [
      { firstName: 'Ahmet', lastName: 'Yılmaz', staffType: 'OFIS_KATIBI', email: 'ahmet@hukuk.com', phone: '05331234567' },
      { firstName: 'Merve', lastName: 'Kara', staffType: 'STAJYER_AVUKAT', email: 'merve@hukuk.com', phone: '05331234568' },
      { firstName: 'Burak', lastName: 'Özkan', staffType: 'MUHASEBE', email: 'burak@hukuk.com', phone: '05331234569' },
      { firstName: 'Deniz', lastName: 'Aksoy', staffType: 'STAJYER_AVUKAT', email: 'deniz@hukuk.com', phone: '05331234570' },
      { firstName: 'Canan', lastName: 'Güneş', staffType: 'SEKRETER', email: 'canan@hukuk.com', phone: '05331234571' },
      { firstName: 'Oğuz', lastName: 'Tekin', staffType: 'ADLI_KATIP', email: 'oguz@hukuk.com', phone: '05331234572' },
      { firstName: 'Pınar', lastName: 'Erdoğan', staffType: 'SEKRETER', email: 'pinar@hukuk.com', phone: '05331234573' },
      { firstName: 'Serkan', lastName: 'Polat', staffType: 'STAJYER_AVUKAT', email: 'serkan@hukuk.com', phone: '05331234574' },
      { firstName: 'Gizem', lastName: 'Çetin', staffType: 'MUHASEBE', email: 'gizem@hukuk.com', phone: '05331234575' },
      { firstName: 'Tolga', lastName: 'Yavuz', staffType: 'ARSIV', email: 'tolga@hukuk.com', phone: '05331234576' },
    ];
    let created = 0;
    let existing = 0;
    let skippedForReview = 0;
    let skippedForReactivationReview = 0;
    for (const s of staff) {
      try {
        const res: any = await this.staffService!.create(tenantId, s, {
          userId: actor.userId, role: actor.role, requestId, source: 'SEED',
        });
        if (res?._existingReturned) existing++;
        else created++;
      } catch (e: any) {
        if (e instanceof ConflictException && (e.getResponse() as any)?.code === 'SIMILAR_NAME_REVIEW') {
          skippedForReview++;
          continue;
        }
        if (e instanceof ConflictException && (e.getResponse() as any)?.code === 'STAFF_REACTIVATION_REVIEW') {
          skippedForReactivationReview++;
          continue;
        }
        throw e;
      }
    }
    return {
      created,
      existing,
      skippedForReview,
      skippedForReactivationReview,
      message:
        `${created} personel oluşturuldu (${existing} mevcut, ${skippedForReview} isim-benzerliği nedeniyle atlandı` +
        (skippedForReactivationReview > 0 ? `, ${skippedForReactivationReview} pasif kayıt yeniden etkinleştirme incelemesi gerektirdiği için atlandı` : '') +
        ')',
    };
  }


  /**
   * OWN-13 I02-R3 (owner D04/D05/D07, RATIFIED): `actor` ZORUNLU ve elevated olmalıdır —
   * `assertCanRunElevatedClientBulkOperation` HİÇBİR satır yazılmadan ÖNCE çağrılır. Kayıtlar
   * artık `prisma.client.create` DEĞİL, kanonik `ClientService.create` üzerinden yazılır: R1
   * (D01/actor tenant eşitliği), R1A (reactivate lifecycle kapısı), checksum (Faz 1) ve audit
   * tek merkezden otomatik uygulanır — ikinci bir dedup/otorite mantığı İCAT EDİLMEZ.
   * Satır-bazlı devam KORUNUR (D07): bir satırın hatası önceki başarıları geri almaz, sonraki
   * satırlar denenmeye devam eder; `failed` açıkça sayılır (hata sessizce başarı sayılmaz).
   */
  async seedClients(tenantId: string, actor: ClientMutationActorContext) {
    await this.clientService.assertCanRunElevatedClientBulkOperation(tenantId, actor);

    // Task A/Faz 1 (seed kalite referansı): TCKN/VKN değerleri GEÇERLİ mod-10/11 checksum + benzersiz.
    // Eski seri 12345678901-04 / 1234567891-95 geçersizdi.
    const clients = [
      { name: 'ABC Holding A.Ş.', displayName: 'ABC Holding A.Ş.', type: 'COMPANY', companyName: 'ABC Holding A.Ş.', vkn: '1234567890', identityNo: '1234567890', email: 'info@abcholding.com', phone: '02121234567', city: 'İstanbul' },
      { name: 'XYZ Tekstil Ltd. Şti.', displayName: 'XYZ Tekstil Ltd. Şti.', type: 'COMPANY', companyName: 'XYZ Tekstil Ltd. Şti.', vkn: '1234567904', identityNo: '1234567904', email: 'info@xyztekstil.com', phone: '02121234568', city: 'Bursa' },
      { name: 'Mehmet Akın', displayName: 'Mehmet Akın', type: 'PERSON', firstName: 'Mehmet', lastName: 'Akın', tckn: '12345678028', identityNo: '12345678028', email: 'mehmet@email.com', phone: '05351234567', city: 'Ankara' },
      { name: 'Ayşe Yıldırım', displayName: 'Ayşe Yıldırım', type: 'PERSON', firstName: 'Ayşe', lastName: 'Yıldırım', tckn: '12345678196', identityNo: '12345678196', email: 'ayse@email.com', phone: '05351234568', city: 'İzmir' },
      { name: 'Delta İnşaat A.Ş.', displayName: 'Delta İnşaat A.Ş.', type: 'COMPANY', companyName: 'Delta İnşaat A.Ş.', vkn: '1234567912', identityNo: '1234567912', email: 'info@deltainsaat.com', phone: '02121234569', city: 'İstanbul' },
      { name: 'Gamma Otomotiv Ltd.', displayName: 'Gamma Otomotiv Ltd.', type: 'COMPANY', companyName: 'Gamma Otomotiv Ltd.', vkn: '1234567920', identityNo: '1234567920', email: 'info@gammaoto.com', phone: '02121234570', city: 'Kocaeli' },
      { name: 'Ali Vural', displayName: 'Ali Vural', type: 'PERSON', firstName: 'Ali', lastName: 'Vural', tckn: '12345678264', identityNo: '12345678264', email: 'ali@email.com', phone: '05351234569', city: 'Antalya' },
      { name: 'Omega Gıda San.', displayName: 'Omega Gıda San.', type: 'COMPANY', companyName: 'Omega Gıda San. Tic. A.Ş.', vkn: '1234567938', identityNo: '1234567938', email: 'info@omegagida.com', phone: '02121234571', city: 'Konya' },
      { name: 'Fatma Demir', displayName: 'Fatma Demir', type: 'PERSON', firstName: 'Fatma', lastName: 'Demir', tckn: '12345678332', identityNo: '12345678332', email: 'fatma@email.com', phone: '05351234570', city: 'Adana' },
      { name: 'Beta Enerji A.Ş.', displayName: 'Beta Enerji A.Ş.', type: 'COMPANY', companyName: 'Beta Enerji A.Ş.', vkn: '1234567945', identityNo: '1234567945', email: 'info@betaenerji.com', phone: '02121234572', city: 'Ankara' },
    ];
    let created = 0;
    let existing = 0;
    let failed = 0;
    for (const c of clients) {
      try {
        const result = await this.clientService.create(tenantId, c, actor);
        // ClientService.create() KENDİ dedup'ını yapar (tckn/vkn/identityNo) — kapsam içi aktif eşleşme
        // `_existingReturned` ile (maskeli) döner (yeni satır YAZMAZ); yalnız GERÇEKTEN yeni oluşan satır
        // `created` sayılır (eski `if (!exists) created++` ile AYNI anlam).
        if ((result as any)?._existingReturned) existing++;
        else created++;
      } catch (e: any) {
        // CL-R04 (owner 2026-10-29/30): kapsam dışı ya da pasif mükerrer kimlik 409 DUPLICATE_IDENTITY(_INACTIVE) →
        // seed için "mevcut" (idempotent yeniden koşum); yazılmaz, profil okunmaz. Öteki hatalar YUTULMAZ (failed).
        const code = e instanceof ConflictException ? (e.getResponse() as any)?.code : undefined;
        if (code === 'DUPLICATE_IDENTITY' || code === 'DUPLICATE_IDENTITY_INACTIVE') {
          existing++;
          continue;
        }
        failed++;
        this.logger.warn(`Müvekkil seed edilemedi: ${c.name} - ${e?.message}`);
      }
    }
    return { created, existing, failed, message: `${created} müvekkil oluşturuldu (${existing} mevcut)` };
  }

  async seedDebtors(tenantId: string) {
    // 20 Şahıs Borçlu
    const individualDebtors = [
      { name: 'Hasan Kara', type: 'INDIVIDUAL', identityNo: '98765432101', email: 'hasan@email.com', phone: '05401234567' },
      { name: 'Veli Yılmaz', type: 'INDIVIDUAL', identityNo: '98765432102', email: 'veli@email.com', phone: '05401234568' },
      { name: 'Zehra Özdemir', type: 'INDIVIDUAL', identityNo: '98765432103', email: 'zehra@email.com', phone: '05401234569' },
      { name: 'Murat Şen', type: 'INDIVIDUAL', identityNo: '98765432104', email: 'murat@email.com', phone: '05401234570' },
      { name: 'Seda Acar', type: 'INDIVIDUAL', identityNo: '98765432105', email: 'seda@email.com', phone: '05401234571' },
      { name: 'Kemal Yıldız', type: 'INDIVIDUAL', identityNo: '98765432106', email: 'kemal@email.com', phone: '05401234572' },
      { name: 'Ayşe Demir', type: 'INDIVIDUAL', identityNo: '98765432107', email: 'ayse.demir@email.com', phone: '05401234573' },
      { name: 'Mehmet Çelik', type: 'INDIVIDUAL', identityNo: '98765432108', email: 'mehmet.celik@email.com', phone: '05401234574' },
      { name: 'Fatma Yılmaz', type: 'INDIVIDUAL', identityNo: '98765432109', email: 'fatma.yilmaz@email.com', phone: '05401234575' },
      { name: 'Ali Öztürk', type: 'INDIVIDUAL', identityNo: '98765432110', email: 'ali.ozturk@email.com', phone: '05401234576' },
      { name: 'Emine Kaya', type: 'INDIVIDUAL', identityNo: '98765432111', email: 'emine.kaya@email.com', phone: '05401234577' },
      { name: 'Mustafa Arslan', type: 'INDIVIDUAL', identityNo: '98765432112', email: 'mustafa.arslan@email.com', phone: '05401234578' },
      { name: 'Hatice Şahin', type: 'INDIVIDUAL', identityNo: '98765432113', email: 'hatice.sahin@email.com', phone: '05401234579' },
      { name: 'İbrahim Koç', type: 'INDIVIDUAL', identityNo: '98765432114', email: 'ibrahim.koc@email.com', phone: '05401234580' },
      { name: 'Zeynep Aydın', type: 'INDIVIDUAL', identityNo: '98765432115', email: 'zeynep.aydin@email.com', phone: '05401234581' },
      { name: 'Ahmet Polat', type: 'INDIVIDUAL', identityNo: '98765432116', email: 'ahmet.polat@email.com', phone: '05401234582' },
      { name: 'Elif Güneş', type: 'INDIVIDUAL', identityNo: '98765432117', email: 'elif.gunes@email.com', phone: '05401234583' },
      { name: 'Osman Erdoğan', type: 'INDIVIDUAL', identityNo: '98765432118', email: 'osman.erdogan@email.com', phone: '05401234584' },
      { name: 'Merve Aksoy', type: 'INDIVIDUAL', identityNo: '98765432119', email: 'merve.aksoy@email.com', phone: '05401234585' },
      { name: 'Burak Tekin', type: 'INDIVIDUAL', identityNo: '98765432120', email: 'burak.tekin@email.com', phone: '05401234586' },
    ];

    // 20 Kurum Borçlu
    const companyDebtors = [
      { name: 'Sigma Ticaret Ltd. Şti.', type: 'COMPANY', identityNo: '9876543210', taxOffice: 'Kadıköy', email: 'info@sigma.com', phone: '02161234567' },
      { name: 'Kappa İnşaat A.Ş.', type: 'COMPANY', identityNo: '9876543211', taxOffice: 'Beşiktaş', email: 'info@kappa.com', phone: '02121234580' },
      { name: 'Lambda Tekstil San. Tic. Ltd.', type: 'COMPANY', identityNo: '9876543212', taxOffice: 'Nilüfer', email: 'info@lambda.com', phone: '02241234567' },
      { name: 'Epsilon Gıda Ltd. Şti.', type: 'COMPANY', identityNo: '9876543213', taxOffice: 'Çankaya', email: 'info@epsilon.com', phone: '03121234567' },
      { name: 'Omega Otomotiv A.Ş.', type: 'COMPANY', identityNo: '9876543214', taxOffice: 'Kartal', email: 'info@omega.com', phone: '02161234568' },
      { name: 'Delta Lojistik Ltd. Şti.', type: 'COMPANY', identityNo: '9876543215', taxOffice: 'Ümraniye', email: 'info@delta.com', phone: '02161234569' },
      { name: 'Alfa Yazılım A.Ş.', type: 'COMPANY', identityNo: '9876543216', taxOffice: 'Şişli', email: 'info@alfa.com', phone: '02121234581' },
      { name: 'Beta Enerji San. Tic. A.Ş.', type: 'COMPANY', identityNo: '9876543217', taxOffice: 'Maltepe', email: 'info@beta.com', phone: '02161234570' },
      { name: 'Gamma Mobilya Ltd. Şti.', type: 'COMPANY', identityNo: '9876543218', taxOffice: 'Pendik', email: 'info@gamma.com', phone: '02161234571' },
      { name: 'Zeta Elektronik A.Ş.', type: 'COMPANY', identityNo: '9876543219', taxOffice: 'Bakırköy', email: 'info@zeta.com', phone: '02121234582' },
      { name: 'Eta Kimya San. Ltd. Şti.', type: 'COMPANY', identityNo: '9876543220', taxOffice: 'Gebze', email: 'info@eta.com', phone: '02621234567' },
      { name: 'Theta Makina A.Ş.', type: 'COMPANY', identityNo: '9876543221', taxOffice: 'Konak', email: 'info@theta.com', phone: '02321234567' },
      { name: 'Iota Plastik Ltd. Şti.', type: 'COMPANY', identityNo: '9876543222', taxOffice: 'Osmangazi', email: 'info@iota.com', phone: '02241234568' },
      { name: 'Mu Medikal San. Tic. A.Ş.', type: 'COMPANY', identityNo: '9876543223', taxOffice: 'Yenimahalle', email: 'info@mu.com', phone: '03121234568' },
      { name: 'Nu Tarım Ürünleri Ltd.', type: 'COMPANY', identityNo: '9876543224', taxOffice: 'Seyhan', email: 'info@nu.com', phone: '03221234567' },
      { name: 'Xi İnşaat Malzemeleri A.Ş.', type: 'COMPANY', identityNo: '9876543225', taxOffice: 'Muratpaşa', email: 'info@xi.com', phone: '02421234567' },
      { name: 'Omicron Turizm Ltd. Şti.', type: 'COMPANY', identityNo: '9876543226', taxOffice: 'Bodrum', email: 'info@omicron.com', phone: '02521234567' },
      { name: 'Pi Danışmanlık A.Ş.', type: 'COMPANY', identityNo: '9876543227', taxOffice: 'Çankaya', email: 'info@pi.com', phone: '03121234569' },
      { name: 'Rho Perakende Tic. Ltd.', type: 'COMPANY', identityNo: '9876543228', taxOffice: 'Ataşehir', email: 'info@rho.com', phone: '02161234572' },
      { name: 'Tau Telekomünikasyon A.Ş.', type: 'COMPANY', identityNo: '9876543229', taxOffice: 'Levent', email: 'info@tau.com', phone: '02121234583' },
    ];

    const debtors = [...individualDebtors, ...companyDebtors];
    let created = 0;
    for (const d of debtors) {
      const exists = await this.prisma.debtor.findFirst({ where: { tenantId, identityNo: d.identityNo } });
      if (!exists) {
        await this.prisma.debtor.create({ data: { tenantId, ...d } as any });
        created++;
      }
    }
    return { created, message: `${created} borçlu oluşturuldu (${individualDebtors.length} şahıs, ${companyDebtors.length} kurum)` };
  }


  async seedExecutionOffices(tenantId: string) {
    const offices = [
      { name: 'İstanbul 1. İcra Dairesi', city: 'İSTANBUL', uyapCode: '1001001' },
      { name: 'İstanbul 2. İcra Dairesi', city: 'İSTANBUL', uyapCode: '1001002' },
      { name: 'İstanbul 3. İcra Dairesi', city: 'İSTANBUL', uyapCode: '1001003' },
      { name: 'İstanbul Anadolu 1. İcra Dairesi', city: 'İSTANBUL', uyapCode: '1002001' },
      { name: 'Ankara 1. İcra Dairesi', city: 'ANKARA', uyapCode: '0601001' },
      { name: 'Ankara 2. İcra Dairesi', city: 'ANKARA', uyapCode: '0601002' },
      { name: 'İzmir 1. İcra Dairesi', city: 'İZMİR', uyapCode: '3501001' },
      { name: 'İzmir 2. İcra Dairesi', city: 'İZMİR', uyapCode: '3501002' },
      { name: 'Bursa 1. İcra Dairesi', city: 'BURSA', uyapCode: '1601001' },
      { name: 'Antalya 1. İcra Dairesi', city: 'ANTALYA', uyapCode: '0701001' },
    ];
    let created = 0;
    for (const o of offices) {
      const exists = await this.prisma.executionOffice.findFirst({ where: { tenantId, uyapCode: o.uyapCode } });
      if (!exists) {
        await this.prisma.executionOffice.create({ data: { tenantId, ...o, isActive: true } });
        created++;
      }
    }
    return { created, message: `${created} icra dairesi oluşturuldu` };
  }

  async seedCases(tenantId: string) {
    // Önce gerekli verileri al
    const [clients, debtors, lawyers, offices, takipTurleri, riskler] = await Promise.all([
      this.prisma.client.findMany({ where: { tenantId }, take: 10 }),
      this.prisma.debtor.findMany({ where: { tenantId }, take: 10 }),
      this.prisma.lawyer.findMany({ where: { tenantId }, take: 5 }),
      this.prisma.executionOffice.findMany({ where: { tenantId }, take: 5 }),
      this.prisma.lookupTakipTuru.findMany({ where: { tenantId } }),
      this.prisma.lookupRisk.findMany({ where: { tenantId } }),
    ]);

    if (clients.length === 0 || debtors.length === 0) {
      return { created: 0, message: 'Önce müvekkil ve borçlu verisi oluşturun' };
    }

    const caseTypes = ['GENERAL_EXECUTION', 'CHECK', 'BOND', 'RENTAL', 'MORTGAGE'];
    const amounts = [15000, 25000, 50000, 75000, 100000, 150000, 250000, 500000, 750000, 1000000];
    let created = 0;
    let failed = 0;

    for (let i = 0; i < 10; i++) {
      const fileNumber = `2025/${(1000 + i).toString()}`;
      const exists = await this.prisma.case.findFirst({ where: { tenantId, fileNumber } });
      if (exists) continue;

      const client = clients[i % clients.length];
      const debtor = debtors[i % debtors.length];
      const lawyer = lawyers[i % lawyers.length];
      const office = offices[i % offices.length];
      const takipTuru = takipTurleri[i % takipTurleri.length];
      const risk = riskler[i % riskler.length];

      // C1-B03 (F-SEED-05/06): satır başına 3 yazım (case + caseDebtor + caseLawyer)
      // önceden TRANSACTIONSIZDI — araya düşen hata borçlusuz/avukatsız yarım dosya
      // bırakıyordu. Satır-seviyesi DAR transaction: satır ya bütün ilişkileriyle yazılır
      // ya hiç yazılmaz. Satır-bazlı devam (D07 deseni) KORUNUR: bir satırın hatası
      // önceki başarıları geri almaz, sonraki satırlar denenir, `failed` açıkça sayılır.
      try {
        await this.prisma.$transaction(async (tx) => {
          const newCase = await tx.case.create({
            data: {
              tenantId,
              fileNumber,
              executionFileNumber: `2025/${(5000 + i).toString()} E.`,
              type: caseTypes[i % caseTypes.length] as any,
              clientId: client.id,
              principalAmount: amounts[i],
              caseDate: new Date(2025, 0, 1 + i * 10),
              executionOfficeId: office?.id,
              takipTuruId: takipTuru?.id,
              riskId: risk?.id,
              notes: `Örnek dosya ${i + 1}`,
            },
          });

          await tx.caseDebtor.create({
            data: { caseId: newCase.id, debtorId: debtor.id },
          });

          if (lawyer) {
            await tx.caseLawyer.create({
              data: { caseId: newCase.id, lawyerId: lawyer.id },
            });
          }
        });
        created++;
      } catch (e: any) {
        failed++;
        this.logger.warn(`Örnek dosya seed edilemedi: ${fileNumber} - ${e?.message}`);
      }
    }
    return { created, failed, message: `${created} dosya oluşturuldu` };
  }

  /**
   * Mevcut müvekkillerin name alanını düzelt.
   *
   * OWN-13 I02-R3 (owner D04/D05/D07/D08/D09, RATIFIED): `actor` ZORUNLU ve elevated
   * olmalıdır (D04 — `/seed/fix-clients` de CLIENT seed authority kapsamındadır). `name`/
   * `displayName`/`identityNo` hepsi D02 anlamında HASSAS alandır; merkezi `ClientService.
   * update()` bu dar onarım için teknik olarak UYGUN DEĞİL (generic update kendi `type`/
   * `companyName`/`firstName`/`lastName`'den `displayName`'i YENİDEN HESAPLAR — bunlar
   * gönderilmezse mevcut doğru displayName'i BOŞ string'e döndürür). Owner'ın fallback
   * kararı gereği: aynı `assertCreateIdentityChecksum` + tenant-scoped `updateMany`+`count`
   * + yalnız başarılı satırda audit garantileri elde uygulanır. Satır-bazlı devam KORUNUR;
   * geçersiz checksum'lı legacy kayıt bu ENDPOINT'TEN düzeltilmez (o satır `failed` sayılır,
   * VERİSİ DOKUNULMADAN kalır) — Faz 2/3 remediation'ın kapsamı DEĞİŞMEZ.
   */
  async fixExistingClients(tenantId: string, actor: ClientMutationActorContext) {
    await this.clientService.assertCanRunElevatedClientBulkOperation(tenantId, actor);

    const clients = await this.prisma.client.findMany({
      where: { tenantId },
    });

    let fixed = 0;
    let failed = 0;
    for (const client of clients) {
      if (!client.name || client.name.trim() === '') {
        try {
          const name = client.displayName || client.companyName ||
            `${client.firstName || ''} ${client.lastName || ''}`.trim() ||
            'İsimsiz Müvekkil';
          const identityNo = client.identityNo || client.tckn || client.vkn;
          assertCreateIdentityChecksum({ tckn: client.tckn, vkn: client.vkn });

          const wasFixed = await this.prisma.$transaction(async (tx) => {
            // D09: final write tenant-scoped — orijinal `where: { id }` tenant predicate TAŞIMIYORDU.
            const { count } = await tx.client.updateMany({
              where: { id: client.id, tenantId },
              data: {
                name,
                displayName: client.displayName || name,
                identityNo,
                version: { increment: 1 },
              },
            });
            if (count === 0) return false; // eşzamanlı değişim — audit de yazılmaz
            await this.audit.logInTransaction(tx, {
              tenantId,
              action: 'CLIENT_BULK_FIX',
              entityType: 'CLIENT',
              entityId: client.id,
              userId: actor.userId,
              // D08: yalnız alan ADLARI — hiçbir değer (isim/kimlik no) audit'e YAZILMAZ.
              metadata: { fieldsFixed: ['name', 'displayName', 'identityNo'] },
            });
            return true;
          });

          if (wasFixed) fixed++;
          else failed++;
        } catch (e: any) {
          failed++;
          this.logger.warn(`Müvekkil düzeltilemedi: ${client.id} - ${e?.message}`);
        }
      }
    }
    return { fixed, failed, message: `${fixed} müvekkil düzeltildi` };
  }

  // Mevcut avukatları düzelt (officeId, barCity vb.)
  async fixExistingLawyers(tenantId: string) {
    const office = await this.prisma.office.findFirst({ where: { tenantId } });
    const lawyers = await this.prisma.lawyer.findMany({ where: { tenantId } });

    let fixed = 0;
    for (const lawyer of lawyers) {
      const updates: any = {};
      if (!lawyer.officeId && office) updates.officeId = office.id;
      if (!lawyer.barCity) updates.barCity = 'İstanbul';
      if (!lawyer.title) updates.title = lawyer.role === 'INTERN' ? 'Stj. Av.' : 'Av.';
      
      if (Object.keys(updates).length > 0) {
        await this.prisma.lawyer.update({ where: { id: lawyer.id }, data: updates });
        fixed++;
      }
    }
    return { fixed, message: `${fixed} avukat düzeltildi` };
  }

  // Kamu kurumlarını Debtor tablosuna da ekle (borçlu olarak kullanılabilmesi için)
  async seedPublicInstitutionDebtors(tenantId: string) {
    this.logger.log('Kamu kurumları borçlu olarak ekleniyor...');
    
    // Önce PublicInstitution tablosunda veri var mı kontrol et
    const institutionCount = await this.prisma.publicInstitution.count();
    this.logger.log(`PublicInstitution tablosunda ${institutionCount} kayıt var`);
    
    // Eğer PublicInstitution tablosu boşsa, önce seed et
    if (institutionCount === 0) {
      this.logger.log('PublicInstitution tablosu boş, önce seed ediliyor...');
      await this.seedPublicInstitutions();
    }
    
    // C1-B03 (F-SEED-05/06): önceden "limit yok" — ~850+ kurum için kurum başına
    // findFirst+create (sınırsız, ~1700 sorgu). Model: BOUNDED BATCH. Mevcut kayıtlar
    // TEK okuma ile (tenant-scoped detsisNo kümesi) çıkarılır, eksikler deterministik
    // chunk'larla `createMany` yazılır. Bir chunk düşerse satır-bazlı devam (D07 deseni):
    // o chunk tek tek denenir, hatalı satır `failed` sayılır, kalan chunk'lar devam eder.
    const institutions = await this.prisma.publicInstitution.findMany({
      where: { isActive: true },
    });

    this.logger.log(`${institutions.length} kurum bulundu, borçlu olarak ekleniyor...`);

    // Kurum türünü belirle (schema'daki enum değerlerine göre)
    // PublicInstitutionType: BAKANLIK, BELEDIYE, IL_OZEL_IDARESI, UNIVERSITE, KIT, DIGER_KAMU
    const institutionTypeMap: Record<string, string> = {
      BAKANLIK: 'BAKANLIK',
      GENEL_MUDURLUK: 'DIGER_KAMU',
      BASKANLIK: 'DIGER_KAMU',
      KURUL: 'DIGER_KAMU',
      KURUM: 'KIT',
      UNIVERSITE: 'UNIVERSITE',
      BELEDIYE: 'BELEDIYE',
      IL_OZEL_IDARESI: 'IL_OZEL_IDARESI',
      VALILIK: 'DIGER_KAMU',
      KAYMAKAMLIK: 'DIGER_KAMU',
      MAHKEME: 'DIGER_KAMU',
      SAVCILIK: 'DIGER_KAMU',
      HASTANE: 'DIGER_KAMU',
      ICRA_DAIRESI: 'DIGER_KAMU',
    };

    const existingRows = await this.prisma.debtor.findMany({
      where: { tenantId, detsisNo: { in: institutions.map((i) => i.detsisNo) } },
      select: { detsisNo: true },
    });
    const existingSet = new Set(existingRows.map((r) => r.detsisNo));

    const toCreate = institutions
      .filter((inst) => !existingSet.has(inst.detsisNo))
      .map((inst) => {
        const debtorData: any = {
          tenantId,
          type: 'PUBLIC_INSTITUTION',
          name: inst.name,
          institutionName: inst.name,
          detsisNo: inst.detsisNo,
          institutionType: institutionTypeMap[inst.category] || 'DIGER_KAMU',
          identityNo: inst.detsisNo,
        };
        if (inst.kepAddress) {
          debtorData.kepAddress = inst.kepAddress;
        }
        return debtorData;
      });

    let created = 0;
    let failed = 0;
    const BATCH_SIZE = 100; // deterministik sınır — tek sınırsız döngü kalmadı
    for (let i = 0; i < toCreate.length; i += BATCH_SIZE) {
      const chunk = toCreate.slice(i, i + BATCH_SIZE);
      try {
        const res = await this.prisma.debtor.createMany({ data: chunk });
        created += res.count;
      } catch (chunkErr: any) {
        this.logger.warn(
          `Kurum-borçlu chunk yazımı düştü (${chunk.length} satır), satır-bazlı deneniyor: ${chunkErr?.message}`,
        );
        for (const row of chunk) {
          try {
            await this.prisma.debtor.create({ data: row });
            created++;
          } catch (err: any) {
            this.logger.warn(`Kurum eklenemedi: ${row.name} - ${err?.message}`);
            failed++;
          }
        }
      }
    }

    // Eski sözleşme korunur: `skipped` = zaten var olan KURUM sayısı + yazılamayan satırlar.
    const skipped = institutions.length - toCreate.length + failed;
    this.logger.log(`Kamu kurumu borçluları: ${created} oluşturuldu, ${skipped} atlandı`);
    return { created, skipped, failed, message: `${created} kamu kurumu borçlu olarak eklendi` };
  }

  // Kamu kurumları seed (DETSİS verileri + UYAP İcra Daireleri)
  async seedPublicInstitutions() {
    this.logger.log('Kamu kurumları seed ediliyor...');
    
    // Mevcut kamu kurumları verileri
    const allData = [
      ...PUBLIC_INSTITUTIONS_DATA, 
      ...EXTENDED_INSTITUTIONS_DATA, 
      ...SAVCILIK_DATA,
      ...ALL_BELEDIYE_DATA,
      ...ALL_BELEDIYE_DATA_2,
      ...HASTANE_DATA,
      ...KAMU_HASTANE_DATA,
      ...DEVLET_HASTANE_DATA,
      ...MAHKEME_DATA,
    ];
    
    // 81 İl UYAP İcra Dairelerini PublicInstitution'a ekle (852 kayıt)
    const icraDaireleri = UYAP_ICRA_ALL_DATA.map(u => ({
      detsisNo: `UYAP-${u.birimId}`,
      name: u.name,
      category: 'ICRA_DAIRESI' as any,
      city: u.city,
    }));
    
    let created = 0;
    let skipped = 0;

    // Önce normal kamu kurumlarını ekle
    for (const inst of allData) {
      const existing = await this.prisma.publicInstitution.findUnique({
        where: { detsisNo: inst.detsisNo },
      });

      if (existing) {
        skipped++;
        continue;
      }

      await this.prisma.publicInstitution.create({
        data: {
          detsisNo: inst.detsisNo,
          name: inst.name,
          category: inst.category as any,
          city: inst.city,
          district: (inst as any).district,
          isActive: true,
        },
      });
      created++;
    }

    // Sonra 81 il icra dairelerini ekle
    for (const icra of icraDaireleri) {
      const existing = await this.prisma.publicInstitution.findUnique({
        where: { detsisNo: icra.detsisNo },
      });

      if (existing) {
        skipped++;
        continue;
      }

      await this.prisma.publicInstitution.create({
        data: {
          detsisNo: icra.detsisNo,
          name: icra.name,
          category: icra.category,
          city: icra.city,
          isActive: true,
        },
      });
      created++;
    }

    this.logger.log(`Kamu kurumları: ${created} oluşturuldu, ${skipped} atlandı`);
    return { created, skipped, message: `${created} kamu kurumu oluşturuldu` };
  }
}
