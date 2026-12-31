// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
// (CI emsali: case-create-instrument-admission.http.db-gated.integration.spec.ts).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, ServiceUnavailableException, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';
import { StorageModule } from '../../../common/storage/storage.module';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';
import { CaseModule } from '../case.module';
import { metinOnayla, SABIT_METINLER } from '../../../../test/belge-metni-onayi';

/**
 * Dosya açılışında takip sınıflandırması (#2847 bulgusu) — GERÇEK HTTP + disposable PostgreSQL.
 *
 * Kusur (önceden var olan): CreateCaseDto takipTuruId / asamaId / riskId / durumEtiketiId / mahiyetTipiId /
 * mahiyetKodu alanlarını kabul ediyor, CaseService.create() ise YAZMIYORDU → sihirbazda "Kambiyo - Çek" seçilen dosya
 * takipTuruId=NULL açılıyor, belge üretimi açık takip yolu seçimini bulamayıp ilamsız varsayımına (explicit=false)
 * düşüyordu.
 *
 * Ölçülen: (1) alanlar satıra yazılır; (2) kayıtlı takip türü + evrak türü doğru şablona ulaşır (GET belge uçları
 * yazma yapmaz — üretim kaydı / denetim oluşmaz); (3) çek bulunması tek başına kambiyo SEÇTİRMEZ (kullanıcı ilamsız
 * seçtiyse ilamsız; seçim yoksa eski davranış + explicit=false); (4) başka büroya ait / var olmayan lookup id'sinde
 * istek bütün olarak 400 ve tenant'ta HİÇBİR satır yok; düzeltilmiş istek tekil kayıt üretir; (5) sınıflandırmasız
 * açılış (isteğe bağlı sözleşme) etkilenmez.
 *
 * Gerçek giriş yolu: HTTP → CaseController / TemplateEngineController (JwtAuthGuard) → servisler → gerçek Nest DI →
 * disposable PostgreSQL. Yalnız JWT imza doğrulaması DB'den okunan test kimliğiyle değiştirilir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('CASE-CREATE-CLASSIFICATION DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

/** JwtStrategy → validateUser sözleşmesi: req.user DB'den okunan tam User satırı; pasif kullanıcı reddedilir. */
class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({
      where: { id: String(req.headers['x-test-user-id']) },
      include: { tenant: true },
    });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeWithDisposableDb('Dosya açılışı takip sınıflandırması — POST /cases → satır → belge şablonu (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  const tenantIds = new Set<string>();
  const savedManualFlag = process.env.MANUAL_CASE_INSTRUMENTS;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        StorageModule,
        ErrorLogModule,
        MetricsRegistryModule,
        CaseModule,
        TemplateEngineModule,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new DbUserIdentityGuard(() => prisma))
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();
  });

  afterEach(() => {
    if (savedManualFlag === undefined) delete process.env.MANUAL_CASE_INSTRUMENTS;
    else process.env.MANUAL_CASE_INSTRUMENTS = savedManualFlag;
  });

  afterAll(async () => {
    await app?.close();
    for (const tenantId of tenantIds) {
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await sentetikOranSil(prisma, [tenantId]);
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  /** Tenant + kullanıcı + borçlu + büronun lookup kataloğu (sihirbazın seçtiği kodlar). */
  async function fixture(label: string) {
    const suffix = randomUUID().slice(0, 8);
    const tenantId = `test-ci-cls-${label}-${suffix}`;
    tenantIds.add(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, name: `CI CLS ${label}`, slug: tenantId } });
    await sentetikOranSatirlari(prisma, tenantId); // belge, takip gününün oranı olmadan üretilmez
    const user = await prisma.user.create({
      data: { tenantId, email: `cls-${label}-${suffix}@example.test`, name: 'Cls', surname: 'Aktor', role: 'ADMIN' },
    });
    await metinOnayla(prisma, tenantId, user.id, ...SABIT_METINLER); // resmî ihtar metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    const debtor = await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: `CLS keşideci ${label}` } as never });
    const takipTuru = async (code: string, name: string) => (await prisma.lookupTakipTuru.create({ data: { tenantId, code, name } })).id;
    const lookups = {
      kambiyoCek: await takipTuru('KAMBIYO_CEK', 'Kambiyo - Çek'),
      kambiyoSenet: await takipTuru('KAMBIYO_SENET', 'Kambiyo - Senet'),
      ilamsizGenel: await takipTuru('ILAMSIZ_GENEL', 'İlamsız Genel Haciz'),
      asama: (await prisma.lookupAsama.create({ data: { tenantId, code: 'DOSYA_ACILDI', name: 'Dosya Açıldı' } })).id,
      risk: (await prisma.lookupRisk.create({ data: { tenantId, code: 'ORTA', name: 'Orta' } as never })).id,
      durumEtiketi: (await prisma.lookupDurumEtiketi.create({ data: { tenantId, code: 'TAKIPTE', name: 'Takipte' } as never })).id,
      mahiyetCek: (await prisma.lookupMahiyetTipi.create({ data: { tenantId, code: 'CEK', name: 'Çek Alacağı' } })).id,
      mahiyetPara: (await prisma.lookupMahiyetTipi.create({ data: { tenantId, code: 'PARA', name: 'Genel Para Alacağı' } })).id,
    };
    return { tenantId, userId: user.id, debtorId: debtor.id, suffix, lookups, fileNumber: `CI-CLS-${label}-${suffix}` };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** Sihirbazın manuel çek kaydı (routeClaimRawsForManualInstruments çıktısı şekli). */
  const manualCek = (documentNo: string, amount = 15_000) => ({
    type: 'CEK',
    amount,
    issueDate: '2026-01-10',
    documentNo,
    currency: 'TRY',
    source: 'MANUAL',
  });

  /** Kambiyo sihirbazı → Çek → Haciz gövdesi (web doCreateCase şekli; #2847 ölçümündeki seçimler). */
  const kambiyoCekBody = (f: Fixture) => ({
    fileNumber: f.fileNumber,
    type: 'CHECK',
    interestType: 'YASAL', // çek dosyasında seçilmemiş tür tahmin edilmez, açıkça seçilir; ticari faiz kodu doğrulanana kadar belge çıkmaz (soru 22-A)
    subType: 'FORM_10',
    subCategory: 'GENEL',
    executionPath: 'HACIZ',
    takipTuruId: f.lookups.kambiyoCek,
    asamaId: f.lookups.asama,
    riskId: f.lookups.risk,
    durumEtiketiId: f.lookups.durumEtiketi,
    mahiyetTipiId: f.lookups.mahiyetCek,
    mahiyetKodu: 'CEK',
    // Satır içi yeni taraflar: red senaryosunda HİÇBİRİ yaratılmamalı
    creditors: [{ type: 'INDIVIDUAL', name: 'Ayşe Alacaklı', phone: '5550001133', address: 'Kadıköy / İstanbul' }],
    lawyers: [{ name: 'Ada', surname: 'Vekil', barNumber: `BR-${f.fileNumber}` }],
    caseDebtors: [{ debtorId: f.debtorId, role: 'KESIDECI' }],
    instruments: [manualCek(`CK-${f.suffix}`)],
  });

  const postCase = (userId: string, payload: object) =>
    request(app.getHttpServer()).post('/cases').set('x-test-user-id', userId).send(payload);
  /** Takip talebinin istediği faiz senet kalemine de yazılır (onaylı kalem düzeltmesinin sonucu); yazılmazsa iki belge de durur (soru 23-A). Çekte ibraz günü de yazılır (T-04). */
  const faiziKalemeYaz = async (caseId: string) => {
    await prisma.case.update({ where: { id: caseId }, data: { startDate: new Date('2026-02-01'), caseDate: new Date('2026-02-01') } });
    await prisma.claimItem.updateMany({ where: { caseId }, data: { interestType: 'YASAL', interestRate: 24, interestStartDate: new Date('2026-02-01') } });
    await prisma.caseInstrument.updateMany({ where: { caseId, instrumentType: 'CEK' }, data: { presentmentDate: new Date('2026-02-01'), presentmentDateSource: 'Sentetik banka şerhi' } });
  };
  const getDoc = (userId: string, path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', userId);

  /** Dosya açılışının yazabileceği her şey — "istek bütün olarak reddedildi" iddiasının ölçüm birimi. */
  async function tenantRowCounts(tenantId: string) {
    const [cases, instruments, claimItems, dues, clients, lawyers, caseDebtors, approvals, audits, artifacts] = await Promise.all([
      prisma.case.count({ where: { tenantId } }),
      prisma.caseInstrument.count({ where: { tenantId } }),
      prisma.claimItem.count({ where: { tenantId } }),
      prisma.due.count({ where: { case: { tenantId } } }),
      prisma.client.count({ where: { tenantId } }),
      prisma.lawyer.count({ where: { tenantId } }),
      prisma.caseDebtor.count({ where: { case: { tenantId } } }),
      prisma.officeApprovalRequest.count({ where: { tenantId } }),
      prisma.auditLog.count({ where: { tenantId } }),
      prisma.documentArtifact.count({ where: { tenantId } }),
    ]);
    return { cases, instruments, claimItems, dues, clients, lawyers, caseDebtors, approvals, audits, artifacts };
  }

  it('ilk operasyon sorumlusu izi tamamlanamazsa dosya, taraflar ve izler geri alınır; tekrar tek kez yazılır', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('owner-rollback');
    const staff = await prisma.staffMember.create({
      data: { tenantId: f.tenantId, firstName: 'İlk', lastName: 'Sorumlu', staffType: 'DIGER' },
    });
    const body = { ...kambiyoCekBody(f), responsibleStaffId: staff.id };
    const before = await tenantRowCounts(f.tenantId);
    const audit = app.get(AuditService);
    const append = audit.logInTransaction.bind(audit);
    const failed = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx, entry) => {
      await append(tx, entry);
      if (entry.tenantId === f.tenantId && entry.metadata?.changeType === 'OPERATION_OWNER_INITIALIZED') {
        throw new ServiceUnavailableException('Test: ilk sorumlu izi tamamlanamadı');
      }
    });
    try {
      expect((await postCase(f.userId, body)).status).toBe(503);
      expect(await tenantRowCounts(f.tenantId)).toEqual(before);
    } finally {
      failed.mockRestore();
    }

    expect((await postCase(f.userId, body)).status).toBe(201);
    const row = await prisma.case.findFirstOrThrow({ where: { tenantId: f.tenantId, fileNumber: f.fileNumber } });
    expect(row).toMatchObject({ responsibleLawyerId: null, responsibleStaffId: staff.id });
    const events = await prisma.auditLog.findMany({
      where: {
        tenantId: f.tenantId, entityType: 'CASE', entityId: row.id,
        metadata: { path: ['changeType'], equals: 'OPERATION_OWNER_INITIALIZED' },
      },
    });
    expect(events).toMatchObject([{
      userId: f.userId,
      oldValues: { responsibleLawyerId: null, responsibleStaffId: null },
      newValues: { responsibleLawyerId: null, responsibleStaffId: staff.id },
    }]);
  });

  it('KAMBİYO - ÇEK: sınıflandırma alanları satıra yazılır; kayıtlı takip türü + çek kaydı Örnek 1 kambiyo çek / Örnek 10 şablonuna ulaşır (explicit)', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('kcek');
    const res = await postCase(f.userId, kambiyoCekBody(f));
    expect(res.status).toBe(201);

    const row = await prisma.case.findFirstOrThrow({ where: { tenantId: f.tenantId, fileNumber: f.fileNumber } });
    expect(row).toMatchObject({
      type: 'CHECK',
      subType: 'FORM_10',
      takipTuruId: f.lookups.kambiyoCek,
      asamaId: f.lookups.asama,
      riskId: f.lookups.risk,
      durumEtiketiId: f.lookups.durumEtiketi,
      mahiyetTipiId: f.lookups.mahiyetCek,
      mahiyetKodu: 'CEK',
    });

    await faiziKalemeYaz(row.id);
    // Çekin ibraz günü yoksa faiz hesabı durur, takip talebi de aynı nedenle çıkmaz (T-04)
    await prisma.caseInstrument.updateMany({ where: { caseId: row.id }, data: { presentmentDate: null } });
    // Nedeni yalnız müvekkilin mali bilgisini görebilen kişi okur (GG-2)
    const izinsiz = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect([izinsiz.status, izinsiz.body.code, izinsiz.body.message]).toEqual([400, 'INTEREST_RATE_UNAVAILABLE', 'Belge üretilmedi: Dosyanın tutar hesabı tamamlanamadı. Ayrıntı için dosyanın hesap özetine bakın.']);
    await grantClientFinance(prisma, f.tenantId, f.userId, row.clientId!);
    const eksik = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect([eksik.status, eksik.body.code, eksik.body.message]).toEqual([400, 'INTEREST_RATE_UNAVAILABLE', expect.stringContaining('çekin ibraz günü kayıtlı değil')]);
    // S41: dayanağı yazılmamış (vadeden kopyalanmış) gün de hesabı ve belgeyi durdurur
    await prisma.caseInstrument.updateMany({ where: { caseId: row.id }, data: { presentmentDate: new Date('2026-02-01'), presentmentDateSource: null } });
    expect((await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`)).body.message).toContain('dayanağı yazılmamış');
    await prisma.caseInstrument.updateMany({ where: { caseId: row.id }, data: { presentmentDate: new Date('2026-02-01'), presentmentDateSource: 'Sentetik banka şerhi' } });
    // Metin biçimi çek tazminatını sabit sözle ister: kalemi kayıtlı değilse çıkmaz
    const tazminatsiz = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect([tazminatsiz.status, tazminatsiz.body.code]).toEqual([400, 'CEK_TAZMINATI_KALEMI_YOK']);
    await prisma.claimItem.create({
      data: {
        tenantId: f.tenantId, caseId: row.id, itemType: 'CHECK_PENALTY', originalAmount: 1500, demandedAmount: 1500, amount: 1500, currency: 'TRY',
        description: 'Sentetik çek tazminatı', status: 'ACTIVE', interestAccrualStatus: 'NO_INTEREST',
      } as never,
    });
    // Tazminata faiz istenmediğinden ayrı talep cümlesi gerekir; onaylanana kadar belge durur (53-A)
    const karma = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect([karma.status, karma.body.code]).toEqual([400, 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR']);
    const FAIZSIZ = { interestType: null, interestTypeCode: null, interestRate: null, interestStartDate: null };
    await prisma.claimItem.updateMany({ where: { caseId: row.id }, data: { ...FAIZSIZ, interestStartDateProvenance: null, interestAccrualStatus: 'NO_INTEREST' } });
    await prisma.due.updateMany({ where: { caseId: row.id }, data: FAIZSIZ });
    const before = await tenantRowCounts(f.tenantId);
    const talep = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect({ status: talep.status, code: talep.body.code, message: talep.body.message }).toEqual({ status: 200 });
    expect(talep.body.templateCode).toBe('ORNEK_1_KAMBIYO_CEK');
    expect(talep.body.selection).toEqual({ kind: 'KAMBIYO_CEK', basis: 'TAKIP_TURU', explicit: true, warnings: [] });

    // Resmî ihtar metni onaylanmadan ödeme emri çıkmaz (S36, soru 43)
    const onaysiz = await getDoc(f.userId, `/template-engine/odeme-emri/case/${row.id}`);
    expect([onaysiz.status, onaysiz.body.code]).toEqual([400, 'RESMI_METIN_ONAY_BEKLIYOR']);
    await metinOnayla(prisma, f.tenantId, f.userId, 'ODEME_EMRI_KAMBIYO');
    const odemeEmri = await getDoc(f.userId, `/template-engine/odeme-emri/case/${row.id}`);
    expect(odemeEmri.status).toBe(200);
    expect(odemeEmri.body.title).toBe('ODEME EMRI (ORNEK 10)');
    expect(odemeEmri.body.selection).toMatchObject({ kind: 'KAMBIYO_CEK', explicit: true });
    // GET belge uçları üretim kaydı / denetim yazmaz; mevcut kayıtlar değişmez
    expect(await tenantRowCounts(f.tenantId)).toEqual(before);
  });

  it('ÇEK VAR, KULLANICI İLAMSIZ SEÇTİ: çek kaydı kambiyo SEÇTİRMEZ → Örnek 1 ilamsız / Örnek 7 (explicit, TAKIP_TURU)', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('ilamsiz');
    const res = await postCase(f.userId, {
      ...kambiyoCekBody(f),
      subType: 'FORM_7',
      takipTuruId: f.lookups.ilamsizGenel,
      mahiyetTipiId: f.lookups.mahiyetPara,
      mahiyetKodu: 'PARA',
    });
    expect(res.status).toBe(201);
    const row = await prisma.case.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    expect(row).toMatchObject({ takipTuruId: f.lookups.ilamsizGenel, mahiyetTipiId: f.lookups.mahiyetPara, mahiyetKodu: 'PARA' });
    expect(await prisma.caseInstrument.count({ where: { tenantId: f.tenantId, instrumentType: 'CEK' } })).toBe(1);

    await faiziKalemeYaz(row.id);
    const talep = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect({ status: talep.status, code: talep.body.code, message: talep.body.message }).toEqual({ status: 200 });
    expect(talep.body.templateCode).toBe('ORNEK_1_ILAMSIZ');
    expect(talep.body.selection).toEqual({ kind: 'ILAMSIZ', basis: 'TAKIP_TURU', explicit: true, warnings: [] });
    await metinOnayla(prisma, f.tenantId, f.userId, 'ODEME_EMRI_ILAMSIZ');
    const odemeEmri = await getDoc(f.userId, `/template-engine/odeme-emri/case/${row.id}`);
    expect(odemeEmri.body.title).toBe('ODEME EMRI (ORNEK 7)');
  });

  it('SINIFLANDIRMA VERİLMEDİ (isteğe bağlı sözleşme): 201, alanlar NULL; belge kambiyo SEÇMEZ, seçimsizlik explicit=false + uyarıyla görünür', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('none');
    const body: Record<string, unknown> = { ...kambiyoCekBody(f), subType: undefined };
    for (const k of ['takipTuruId', 'asamaId', 'riskId', 'durumEtiketiId', 'mahiyetTipiId', 'mahiyetKodu']) delete body[k];
    const res = await postCase(f.userId, body);
    expect(res.status).toBe(201);
    const row = await prisma.case.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    expect(row).toMatchObject({ takipTuruId: null, asamaId: null, riskId: null, durumEtiketiId: null, mahiyetTipiId: null, mahiyetKodu: null });

    await faiziKalemeYaz(row.id);
    const talep = await getDoc(f.userId, `/template-engine/takip-talebi/case/${row.id}`);
    expect(talep.body.templateCode).toBe('ORNEK_1_ILAMSIZ');
    expect(talep.body.selection).toEqual({
      kind: 'ILAMSIZ',
      basis: 'NOT_SELECTED',
      explicit: false,
      warnings: ['TAKIP_YOLU_ACIKCA_SECILMEMIS', 'KAMBIYO_SENEDI_VAR_TAKIP_YOLU_SECILMEDI'],
    });
  });

  it('GEÇERSİZ LOOKUP: her sınıflandırma alanında başka büroya ait / var olmayan id → 400; tenant\'ta HİÇBİR satır yok; düzeltilmiş istek tekil kayıt', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('invalid');
    const other = await fixture('other'); // başka büro: kataloğu ayrı
    const invalidCases: Array<[string, string]> = [
      ['takipTuruId', other.lookups.kambiyoCek],
      ['asamaId', other.lookups.asama],
      ['riskId', other.lookups.risk],
      ['durumEtiketiId', other.lookups.durumEtiketi],
      ['mahiyetTipiId', other.lookups.mahiyetCek],
      ['takipTuruId', `yok-${f.suffix}`],
    ];
    const empty = await tenantRowCounts(f.tenantId);
    expect(empty).toMatchObject({ cases: 0, clients: 0, lawyers: 0 });
    for (const [field, value] of invalidCases) {
      const res = await postCase(f.userId, {
        ...kambiyoCekBody(f),
        [field]: value,
        dues: [{ type: 'PRINCIPAL', amount: 1_000, dueDate: '2026-01-10', description: 'Ek kalem' }],
      });
      expect({ field, status: res.status }).toEqual({ field, status: 400 });
      expect(res.body.message).toEqual(expect.stringContaining('Geçersiz lookup ID'));
      expect(await tenantRowCounts(f.tenantId)).toEqual(empty);
    }
    expect(await prisma.case.count({ where: { fileNumber: f.fileNumber } })).toBe(0);

    // Düzeltilmiş istek (aynı taslak, geçerli seçim) tekil kayıt üretir; tekrarı 409 (mükerrer yok)
    const ok = await postCase(f.userId, kambiyoCekBody(f));
    expect(ok.status).toBe(201);
    expect(await tenantRowCounts(f.tenantId)).toMatchObject({ cases: 1, instruments: 1, clients: 1, lawyers: 1, caseDebtors: 1 });
    expect((await postCase(f.userId, kambiyoCekBody(f))).status).toBe(409);
    expect(await prisma.case.count({ where: { tenantId: f.tenantId } })).toBe(1);
    // Başka büronun kataloğuna dokunulmadı
    expect(await prisma.case.count({ where: { tenantId: other.tenantId } })).toBe(0);
  });

  it('BELGE TÜRÜ ÇELİŞKİSİ (belgelenmiş, olgusal): çek alt formu + Kambiyo - Senet takip türü → 400; tenant\'ta HİÇBİR satır yok; düzeltilmiş istek 201', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('kind-conflict');
    const empty = await tenantRowCounts(f.tenantId);
    for (const [subType, takipTuruId] of [
      ['FORM_10_CEK', f.lookups.kambiyoSenet],
      ['FORM_10_BONO', f.lookups.kambiyoCek],
      ['FORM_10_POLICE', f.lookups.kambiyoCek],
    ] as const) {
      const res = await postCase(f.userId, { ...kambiyoCekBody(f), subType, takipTuruId });
      expect({ subType, status: res.status }).toEqual({ subType, status: 400 });
      expect(res.body.code).toBe('CASE_CLASSIFICATION_DOCUMENT_KIND_CONFLICT');
      expect(res.body.message).toEqual(expect.stringContaining('takip oluşturulmadı'));
      expect(await tenantRowCounts(f.tenantId)).toEqual(empty);
    }
    const ok = await postCase(f.userId, { ...kambiyoCekBody(f), subType: 'FORM_10_CEK', takipTuruId: f.lookups.kambiyoCek });
    expect(ok.status).toBe(201);
  });

  it('HUKUKİ TERCİH DENETLENMEZ: çek alt formu + ilamsız genel haciz ve alt formsuz FORM_10 + Kambiyo - Senet kabul edilir', async () => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const f = await fixture('kind-allowed');
    const a = await postCase(f.userId, {
      ...kambiyoCekBody(f),
      subType: 'FORM_10_CEK',
      takipTuruId: f.lookups.ilamsizGenel,
      mahiyetTipiId: f.lookups.mahiyetPara,
      mahiyetKodu: 'PARA',
    });
    expect(a.status).toBe(201);
    const g = await fixture('kind-allowed-2');
    const b = await postCase(g.userId, { ...kambiyoCekBody(g), subType: 'FORM_10', takipTuruId: g.lookups.kambiyoSenet });
    expect(b.status).toBe(201);
  });

  it('EVRAKSIZ, yalnız Due ile ilamsız açılış (mevcut desteklenen akış) etkilenmez; sınıflandırma yazılır', async () => {
    const f = await fixture('plain');
    const res = await postCase(f.userId, {
      fileNumber: f.fileNumber,
      type: 'GENERAL_EXECUTION',
      subType: 'FORM_7',
      takipTuruId: f.lookups.ilamsizGenel,
      mahiyetTipiId: f.lookups.mahiyetPara,
      mahiyetKodu: 'PARA',
      caseDebtors: [{ debtorId: f.debtorId, role: 'ASIL_BORCLU' }],
      dues: [{ type: 'PRINCIPAL', amount: 4_250.5, dueDate: '2026-02-01', description: 'Fatura bedeli' }],
    });
    expect(res.status).toBe(201);
    const row = await prisma.case.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    expect(row).toMatchObject({ type: 'GENERAL_EXECUTION', subType: 'FORM_7', takipTuruId: f.lookups.ilamsizGenel, mahiyetKodu: 'PARA' });
    expect(await prisma.claimItem.count({ where: { tenantId: f.tenantId, itemType: 'PRINCIPAL' } })).toBe(1);
  });
  // ─── K3-L (owner GO 2026-09-30 madde 3): güncelleme yollarında aynı belge türü sözleşmesi ───
  const putCase = (userId: string, id: string, payload: object) =>
    request(app.getHttpServer()).put(`/cases/${id}`).set('x-test-user-id', userId).send(payload);
  const batchUpdate = (userId: string, payload: object) =>
    request(app.getHttpServer()).post('/cases/batch-update').set('x-test-user-id', userId).send(payload);

  async function openKambiyoCase(f: Fixture, fileNumber: string, takipTuruId: string) {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
    const res = await postCase(f.userId, {
      ...kambiyoCekBody(f),
      fileNumber,
      takipTuruId,
      instruments: [manualCek(`CK-${fileNumber}`)],
    });
    expect(res.status).toBe(201);
    return prisma.case.findFirstOrThrow({ where: { tenantId: f.tenantId, fileNumber } });
  }

  it('PUT /cases/:id: alt formu mevcut takip türüyle çelişen kambiyo formuna değiştirmek → 400, satır DEĞİŞMEZ; uyumlu değişiklik ve ilgisiz güncelleme geçer', async () => {
    const f = await fixture('put-kind');
    const row = await openKambiyoCase(f, `${f.fileNumber}-A`, f.lookups.kambiyoCek);

    const bad = await putCase(f.userId, row.id, { subType: 'FORM_10_BONO' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('CASE_CLASSIFICATION_DOCUMENT_KIND_CONFLICT');
    expect((await prisma.case.findUniqueOrThrow({ where: { id: row.id } })).subType).toBe('FORM_10');

    const good = await putCase(f.userId, row.id, { subType: 'FORM_10_CEK' });
    expect(good.status).toBe(200);
    expect((await prisma.case.findUniqueOrThrow({ where: { id: row.id } })).subType).toBe('FORM_10_CEK');

    // Önceden (bu kural yokken) çelişkili kalmış kayıt: alt forma dokunmayan güncelleme ENGELLENMEZ
    await prisma.case.update({ where: { id: row.id }, data: { subType: 'FORM_10_POLICE' } });
    const unrelated = await putCase(f.userId, row.id, { notes: 'ilgisiz güncelleme' });
    expect(unrelated.status).toBe(200);
    expect(await prisma.case.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ notes: 'ilgisiz güncelleme', subType: 'FORM_10_POLICE' });
  });

  it('POST /cases/batch-update: takip türünü çelişen belge türüne çevirmek → 400 + çelişen dosyalar; HİÇBİR dosya güncellenmez; uyumlu değişiklik alt formu boş dosyalar dahil hepsini günceller', async () => {
    const f = await fixture('batch-kind');
    const cekCase = await openKambiyoCase(f, `${f.fileNumber}-C`, f.lookups.kambiyoCek);
    await prisma.case.update({ where: { id: cekCase.id }, data: { subType: 'FORM_10_CEK' } });
    const plainCase = await openKambiyoCase(f, `${f.fileNumber}-P`, f.lookups.kambiyoCek);
    await prisma.case.update({ where: { id: plainCase.id }, data: { subType: null } });

    const bad = await batchUpdate(f.userId, { caseIds: [cekCase.id, plainCase.id], updates: { takipTuruId: f.lookups.kambiyoSenet } });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('CASE_CLASSIFICATION_DOCUMENT_KIND_CONFLICT');
    expect(bad.body.conflicts).toEqual([{ caseId: cekCase.id, fileNumber: cekCase.fileNumber, subType: 'FORM_10_CEK' }]);
    const afterBad = await prisma.case.findMany({ where: { id: { in: [cekCase.id, plainCase.id] } }, select: { takipTuruId: true } });
    expect(afterBad.map((r) => r.takipTuruId)).toEqual([f.lookups.kambiyoCek, f.lookups.kambiyoCek]);

    // Hukuki tercih denetlenmez; uyumlu kambiyo türü alt formu BOŞ dosyayı da günceller (SQL NOT IN + NULL tuzağı)
    const legal = await batchUpdate(f.userId, { caseIds: [cekCase.id, plainCase.id], updates: { takipTuruId: f.lookups.ilamsizGenel } });
    expect(legal.status).toBe(201);
    expect(legal.body.data.updatedCount).toBe(2);
    const back = await batchUpdate(f.userId, { caseIds: [cekCase.id, plainCase.id], updates: { takipTuruId: f.lookups.kambiyoCek } });
    expect(back.status).toBe(201);
    expect(back.body.data.updatedCount).toBe(2);
    const afterBack = await prisma.case.findMany({ where: { id: { in: [cekCase.id, plainCase.id] } }, select: { takipTuruId: true } });
    expect(afterBack.map((r) => r.takipTuruId)).toEqual([f.lookups.kambiyoCek, f.lookups.kambiyoCek]);
  });
});
