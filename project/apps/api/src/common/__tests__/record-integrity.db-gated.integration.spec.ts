import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';

/**
 * 31.12.2026 kayıtlarının veritabanı kuralları (20261231190000, 20261231193000): uygulamayı atlayan yazım da başka büroya ya da dosyaya bağlanamaz, kesinleşmiş
 * kaydı değiştiremez. Her deneme ayrı işlemde yapılır ve geri alınır; bütün değerler sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('RECORD-INTEGRITY DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('Mali kayıtların veritabanı bütünlüğü (tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const x = `bt${randomUUID().slice(0, 8)}`;
  const id = (name: string) => `${x}-${name}`;
  /** `@ad` → bu koşunun kimliği. */
  const own = (sql: string) => sql.replace(/@(\w+)/g, (_all, name: string) => id(name));
  let db: PrismaClient;

  const SEED = [
    `INSERT INTO "Tenant"(id,name,slug,"updatedAt") VALUES ('@A','A','@A',now()),('@B','B','@B',now())`,
    `INSERT INTO "User"(id,"tenantId",email,name,surname,"updatedAt") VALUES ('@uA','@A','@uA@example.test','S','A',now()),('@uA2','@A','@uA2@example.test','S','A',now()),('@uB','@B','@uB@example.test','S','B',now())`,
    `INSERT INTO "Office"(id,"tenantId",name,"updatedAt") VALUES ('@oA','@A','A',now()),('@oB','@B','B',now())`,
    `INSERT INTO "Client"(id,"tenantId",type,"updatedAt") VALUES ('@mA','@A','PERSON',now()),('@mB','@B','PERSON',now())`,
    `INSERT INTO "Case"(id,"tenantId","fileNumber",type,"updatedAt") VALUES ('@dA','@A','1','GENERAL_EXECUTION',now()),('@dA2','@A','2','GENERAL_EXECUTION',now()),('@dB','@B','1','GENERAL_EXECUTION',now())`,
    `INSERT INTO "ClaimItem"(id,"tenantId","caseId","itemType","originalAmount","demandedAmount",amount,"updatedAt") VALUES ('@kA','@A','@dA','PRINCIPAL',1000,1000,1000,now()),('@kA2','@A','@dA2','PRINCIPAL',1000,1000,1000,now()),('@kB','@B','@dB','PRINCIPAL',1000,1000,1000,now())`,
    `INSERT INTO "Collection"(id,"tenantId","caseId",amount,type,date,"updatedAt","idempotencyKey",status) VALUES ('@tA','@A','@dA',777.43,'TAHSILAT',now(),now(),'@i1','CONFIRMED'),('@tAi','@A','@dA',777.43,'TAHSILAT',now(),now(),'@i2','CANCELLED'),('@tA2','@A','@dA2',77,'TAHSILAT',now(),now(),'@i3','CONFIRMED'),('@tB','@B','@dB',5,'TAHSILAT',now(),now(),'@i4','CONFIRMED')`,
    `INSERT INTO "LedgerEntry"(id,"tenantId","caseId","entryType",amount,"updatedAt") VALUES ('@lA','@A','@dA','PAYMENT',777.43,now()),('@lB','@B','@dB','PAYMENT',5,now())`,
    `INSERT INTO "ExpenseRequest"(id,"tenantId","caseId","clientId","totalAmount","createdById","updatedAt") VALUES ('@eA','@A','@dA','@mA',10,'@uA',now()),('@eB','@B','@dB','@mB',10,'@uB',now())`,
    `INSERT INTO "UnownedExpense"(id,"tenantId","caseId",amount,currency,"expenseDate",description,reason,"documentRef","approvalRequestId","createdById","approvedById") VALUES ('@gA','@A','@dA',10,'TRY','2026-12-01','a','b','c','@oa1','@uA','@uA2')`,
    `INSERT INTO "Task"(id,"tenantId",title,"updatedAt") VALUES ('@gorA','@A','g',now())`,
    `UPDATE "Task" SET "caseId"='@dA' WHERE id='@gorA'`,
    `INSERT INTO "Tebligat"(id,"tenantId","caseId","tebligatType","addressType","addressText","recipientName",channel,"updatedAt") SELECT t,'@A',c,(enum_range(NULL::"TebligatType"))[1],(enum_range(NULL::"TebligatAddressType"))[1],'a','r',(enum_range(NULL::"TebligatChannel"))[1],now() FROM (VALUES ('@tebA','@dA'),('@tebA2','@dA2')) v(t,c)`,
    `INSERT INTO "Debtor"(id,"tenantId",type,name,"updatedAt") SELECT '@bor','@A',(enum_range(NULL::"DebtorType"))[1],'b',now()`,
    `INSERT INTO "CaseDebtor"(id,"caseId","debtorId",role,"updatedAt") SELECT k,c,'@bor',(enum_range(NULL::"DebtorRole"))[1],now() FROM (VALUES ('@cdA','@dA'),('@cdA2','@dA2')) v(k,c)`,
    `INSERT INTO "ThirdParty"(id,"tenantId","caseDebtorId",type,name,address,"updatedAt") SELECT k,'@A',c,(enum_range(NULL::"ThirdPartyType"))[1],'u','a',now() FROM (VALUES ('@ucA','@cdA'),('@ucA2','@cdA2')) v(k,c)`,
    `INSERT INTO "rate_source_document"(id,"tenantId","fileName","mimeType",sha256,"sizeBytes",content,"addedBy") VALUES ('@bA','@oA','a','application/pdf','h',3,'abc','@uA'),('@bB','@oB','a','application/pdf','h',3,'abc','@uB')`,
  ];
  const deposit = (values: string) => `INSERT INTO "CaseSecurityDeposit"(id,"tenantId","caseId",basis,form,amount,currency,"depositedAt","depositorName","heldBy","createdById","updatedAt",status,"closedAt","closeReason","closedById","collectionId") VALUES ('@tem','@A',${values})`;
  const HELD = `'@dA','OTHER','CASH',777.43,'TRY','2026-01-05','a','b','@uA',now(),'HELD',null,null,null,null`;
  const fx = (values: string) => `INSERT INTO "CollectionFxConversion"(id,"tenantId","caseId","collectionId","ledgerEntryId","paymentDate","paymentAmount","paymentCurrency","debtCurrency","debtAmount","rateType",rate,"rateDate","rateSource","allocatedAmount","remainderAmount","createdById","rateBasis") VALUES ('@fx','@A','@dA',${values})`;
  const FX = fx(`'@tA','@lA','2026-12-01',777.43,'TRY','USD',18,'DOVIZ_SATIS',43.19,'2026-12-01','TCMB',18,0,'@uA',null`);
  const transfer = (values: string) => `INSERT INTO "UnownedExpenseTransfer"(id,"tenantId","unownedExpenseId",target,"expenseRequestId",reason,"documentRef","approvalRequestId","createdById","approvedById") VALUES (${values})`;
  const proposal = (key: string, kind: string, from: string, to: string, doc = '@bA', status = 'ONAYLANDI') => {
    const amount = kind === 'TTK_1530_ASGARI_GIDERIM';
    return `INSERT INTO "rate_proposal"(id,"tenantId",kind,"validFrom","validTo","annualRate",amount,source,"sourceRef","sourceUrl","verifiedAt","verificationMethod","calculationMethod",origin,"preparedBy","preparedReason","sourceDocumentId",status,"decidedById","decidedAt","decisionReason") VALUES ('${key}','@oA','${kind}','${from}','${to}',${amount ? 'null' : '0.2943'},${amount ? '1943.17' : 'null'},'s','r','u',now(),'v','c','ELLE','@uA','r','${doc}','${status}',${status === 'BEKLIYOR' ? 'null,null,null' : `'@uA',now(),'g'`})`;
  };
  /** Adayın bütün değerlerini taşıyan satır; `change` tek alanı bozar. Adaysız satır onaysızdır. */
  const rate = (key: string, from: string, to: string, proposalId: string | null, type = 'AVANS', change: Record<string, string> = {}) => {
    const row: Record<string, string> = {
      id: `'${key}'`, tenantId: `'@oA'`, interestType: `'${type}'`, validFrom: `'${from}'`, validTo: `'${to}'`, annualRate: '0.2943', source: `'s'`, sourceRef: `'r'`, sourceUrl: `'u'`,
      versionHash: `'h'`, status: `'DOGRULANDI'`, verifiedAt: 'now()', verificationMethod: `'v'`, calculationMethod: `'c'`,
      ...(proposalId ? { proposalId: `'${proposalId}'`, sourceDocumentId: `'@bA'`, approvedById: `'@uA'`, approvedAt: 'now()' } : {}), ...change,
    };
    return `INSERT INTO "rate_schedule"(${Object.keys(row).map((name) => `"${name}"`).join(',')}) VALUES (${Object.values(row).join(',')})`;
  };
  /** Kuraldan önce yazılmış sayılan satır: tetik yalnız bu deyim için kapatılır. */
  const old = (sql: string) => ['SET LOCAL session_replication_role = replica', sql, 'SET LOCAL session_replication_role = origin'];
  const APPROVED = { approvedById: `'@uA'`, approvedAt: 'now()' };
  /** Onaylı ilk yarı, ikinci adayın Ocak-Mart düzeltmesi: Nisan-Haziran eski oranla sürer. */
  const CORRECTION = (change: Record<string, string> = {}) => [
    ...RATE, proposal('@p2', 'AVANS', '2026-01-01', '2026-03-31'), `UPDATE "rate_schedule" SET status='YERINE_GECILDI' WHERE id='@r1'`,
    rate('@r2', '2026-01-01', '2026-03-31', '@p2', 'AVANS', { previousRateId: `'@r1'` }), rate('@r3', '2026-04-01', '2026-06-30', '@p2', 'AVANS', { previousRateId: `'@r1'`, ...change }),
  ];
  const warning = (tebligatId: string) => `INSERT INTO "TaskServiceDateWarning"(id,"tenantId","taskId","tebligatId","previousDay","taskDueDate","createdById") VALUES ('@w','@A','@gorA','${tebligatId}','2026-01-01',now(),'@uA')`;
  const loss = (creator: string, approver: string, reason = 'r', documentRef = 'd') =>
    `INSERT INTO "OfficeLoss"(id,"tenantId","caseId",amount,currency,"differenceBefore",reason,"documentRef","approvalRequestId","createdById","approvedById") VALUES ('@z','@A','@dA',777.43,'TRY',-777.43,'${reason}','${documentRef}','@o','${creator}','${approver}')`;
  const RATE = [proposal('@p1', 'AVANS', '2026-01-01', '2026-06-30'), rate('@r1', '2026-01-01', '2026-06-30', '@p1')];
  const MINIMUM = (key: string, from: string, to: string) => proposal(key, 'TTK_1530_ASGARI_GIDERIM', from, to);

  /** Son deyim denenir; öncekiler kurulumdur. Hepsi geri alınır. */
  const attempt = async (...sql: string[]): Promise<string> => {
    const DONE = 'GERI_AL';
    let step = -1;
    try {
      await db.$transaction(async (tx) => {
        for (const line of sql) { step += 1; await tx.$executeRawUnsafe(own(line)); }
        await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
        throw new Error(DONE);
      });
    } catch (error) {
      const message = String((error as Error).message);
      if (message === DONE) return 'KABUL';
      return step === sql.length - 1 ? message : `KURULUM ${step}: ${message}`;
    }
    return 'KABUL';
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$transaction(async (tx) => { for (const sql of SEED) await tx.$executeRawUnsafe(own(sql)); });
  });
  afterAll(async () => {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica'); // kaynak belgesi silinemez; yalnız test temizliği
      await tx.$executeRawUnsafe(own(`DELETE FROM "rate_source_document" WHERE "tenantId" IN ('@oA','@oB')`));
    });
    await db.tenant.deleteMany({ where: { id: { in: [id('A'), id('B')] } } });
    await db.$disconnect();
  });

  it.each<[string, string[], RegExp]>([
    ['teminat: başka büronun dosyası', [deposit(HELD.replace('@dA', '@dB'))], /CaseSecurityDeposit_caseId_tenantId_fkey/],
    ['teminat: başka büronun tahsilatıyla kapanış', [deposit(HELD.replace(/'HELD'.*/, `'PAID_TO_CREDITOR','2026-01-06','r','@uA','@tB'`))], /same case/],
    ['teminat: aynı büronun başka dosyasındaki tahsilat', [deposit(HELD.replace(/'HELD'.*/, `'PAID_TO_CREDITOR','2026-01-06','r','@uA','@tA2'`))], /same case/],
    ['teminat: boşluktan ibaret gerekçe', [deposit(HELD.replace(/'HELD'.*/, `'RETURNED','2026-01-06','  ','@uA',null`))], /CaseSecurityDeposit_values/],
    ['teminat: yatırmadan önce kapanış', [deposit(HELD.replace(/'HELD'.*/, `'RETURNED','2026-01-04','r','@uA',null`))], /CaseSecurityDeposit_values/],
    ['teminat: sayı olmayan tutar', [deposit(HELD.replace('777.43', `'NaN'`))], /CaseSecurityDeposit_values/],
    ['alacak seçimi: başka büronun kalemi', [`UPDATE "Collection" SET "designatedClaimItemId"='@kB',"designationBasis"='DEBTOR_NOTICE',"designationNoticeDate"='2026-01-01' WHERE id='@tA'`], /same case/],
    ['alacak seçimi: başka dosyanın kalemi', [`UPDATE "Collection" SET "designatedClaimItemId"='@kA2',"designationBasis"='DEBTOR_NOTICE',"designationNoticeDate"='2026-01-01' WHERE id='@tA'`], /same case/],
    ['alacak seçimi: makbuz numarası boşluk', [`UPDATE "Collection" SET "designatedClaimItemId"='@kA',"designationBasis"='RECEIPT',"receiptNo"='  ' WHERE id='@tA'`], /Collection_debt_designation_complete/],
    ...[String.fromCharCode(9), String.fromCharCode(13, 10), String.fromCharCode(160), String.fromCharCode(8239)].map((blank): [string, string[], RegExp] =>
      [`alacak seçimi: makbuz numarası görünmeyen karakter (${blank.charCodeAt(0)})`, [`UPDATE "Collection" SET "designatedClaimItemId"='@kA',"designationBasis"='RECEIPT',"receiptNo"='${blank}' WHERE id='@tA'`], /Collection_debt_designation_complete/]),
    ['teminat: gerekçe yalnız sekme', [deposit(HELD.replace(/'HELD'.*/, `'RETURNED','2026-01-06','${String.fromCharCode(9)}','@uA',null`))], /CaseSecurityDeposit_values/],
    ['yeniden kayıt: iptal edilmemiş tahsilat', [`UPDATE "Collection" SET "replacesCollectionId"='@tA',"reentryReason"='r' WHERE id='@tAi'`], /cancelled collection/],
    ['yeniden kayıt: başka dosyanın iptali', [`UPDATE "Collection" SET "replacesCollectionId"='@tAi',"reentryReason"='r' WHERE id='@tA2'`], /cancelled collection/],
    ['kur: başka büronun defter satırı', [FX.replace('@lA', '@lB')], /same case/],
    ['kur: başka dosyanın tahsilatı', [FX.replace('@tA', '@tA2')], /same case/],
    ['kur: çarpımı tutmayan borç tutarı', [FX.replace(`'USD',18`, `'USD',900`)], /CollectionFxConversion_rate_applied/],
    ['kur: sonradan değiştirme', [FX, `UPDATE "CollectionFxConversion" SET rate=30,"debtAmount"=25.91,"allocatedAmount"=25.91 WHERE id='@fx'`], /immutable/],
    ['kur: silme', [FX, `DELETE FROM "CollectionFxConversion" WHERE id='@fx'`], /cannot be deleted/],
    ['kur: iptal işaretini kaldırma', [FX, `UPDATE "CollectionFxConversion" SET "reversedAt"=now() WHERE id='@fx'`, `UPDATE "CollectionFxConversion" SET "reversedAt"=NULL WHERE id='@fx'`], /immutable/],
    ['aktarım: başka büronun gideri', [transfer(`'@akt','@B','@gA','OFFICE',null,'r','d','@o','@uB','@uA'`)], /same tenant/],
    ['aktarım: başka büronun masraf talebi', [transfer(`'@akt','@A','@gA','CLIENT','@eB','r','d','@o','@uA','@uA2'`)], /same tenant/],
    ['aktarım: başka büronun onaylayanı', [transfer(`'@akt','@A','@gA','OFFICE',null,'r','d','@o','@uA','@uB'`)], /users of the tenant/],
    ['aktarım: belge yalnız sekme', [transfer(`'@akt','@A','@gA','OFFICE',null,'r','${String.fromCharCode(9)}','@o','@uA','@uA2'`)], /reason and document/],
    ['büro zararı: başka büronun onaylayanı', [loss('@uA', '@uB')], /users of the tenant/],
    ['büro zararı: başka büronun hazırlayanı', [loss('@uB', '@uA')], /users of the tenant/],
    ['büro zararı: gerekçe yalnız sekme', [loss('@uA', '@uA2', String.fromCharCode(9))], /reason and document/],
    ['yetki geçmişi: başka büronun kişisi', [`INSERT INTO "FinanceAuthorityChange"(id,"tenantId","permissionKey",action,"subjectUserId","actorUserId",reason) VALUES ('@f','@A','k','ASSIGNED','@uB','@uA','r')`], /users of the tenant/],
    ['takvim teyidi: başka büronun kişisi', [`INSERT INTO "OwnerConfirmation"(id,"tenantId",subject,"contentHash",content,decision,"decidedById") VALUES ('@c','@A','CALENDAR:2027','h','{}','CONFIRMED','@uB')`], /user of the tenant/],
    ['görev uyarısı: başka büronun görevi', [`INSERT INTO "TaskServiceDateWarning"(id,"tenantId","taskId","tebligatId","previousDay","taskDueDate","createdById") VALUES ('@w','@B','@gorA','yok','2026-01-01',now(),'@uB')`], /same tenant/],
    ['görev uyarısı: aynı büronun başka dosyasındaki tebligat', [warning('@tebA2')], /same case/],
    ['görev uyarısı: aynı büronun başka dosyasındaki 89 ihbarnamesi', [warning('THIRD_PARTY:@ucA2:89_1')], /same case/],
    ['görev uyarısı: tanınmayan 89 aşaması', [warning('THIRD_PARTY:@ucA:89_4')], /same case/],
    ['oran: adaysız onaylı satır', [rate('@r1', '2026-01-01', '2026-06-30', null, 'AVANS', APPROVED)], /approved proposal/],
    ...([
      ['oranı', { annualRate: '0.99' }], ['başlangıcı', { validFrom: `'2025-12-31'` }], ['bitişi', { validTo: `'2030-12-31'` }], ['onaylayanı', { approvedById: `'@uB'` }], ['onay günü boş', { approvedAt: 'null' }],
      ['belgesi', { sourceDocumentId: `'@bB'` }], ['belgesi boş', { sourceDocumentId: 'null' }], ['kaynak adresi', { sourceUrl: `'x'` }], ['kaynağı', { sourceRef: `'x'` }], ['hesaplama yöntemi', { calculationMethod: `'x'` }],
      ['doğrulama günü', { verifiedAt: `'2020-01-01'` }], ['bitişi yok', { validTo: 'null' }],
    ] as Array<[string, Record<string, string>]>).map(([ad, change]): [string, string[], RegExp] =>
      [`oran: adayından farklı satır (${ad})`, [RATE[0], rate('@r1', '2026-01-01', '2026-06-30', '@p1', 'AVANS', change)], /approved proposal/]),
    ...([
      ['oranı', { annualRate: '0.99' }], ['dönemi eski satırın dışında', { validTo: `'2026-07-01'` }], ['onaylayanı', { approvedById: `'@uA2'` }], ['belgesi', { sourceDocumentId: `'@bB'` }], ['önceki sürümü yok', { previousRateId: 'null' }],
      ['dönemi yeni adayın içinde', { validFrom: `'2026-03-31'` }],
    ] as Array<[string, Record<string, string>]>).map(([ad, change]): [string, string[], RegExp] => [`oran: düzeltmede kalan günler (${ad})`, CORRECTION(change), /approved proposal/]),
    ['oran: yerine geçilmemiş satırın kalan günleri', CORRECTION().filter((sql) => !sql.startsWith('UPDATE') && !sql.includes(`'@r2'`)), /approved proposal/],
    ['oran: adaysız eski onaylı satırla çakışma', [...old(rate('@eski', '2026-06-30', '2026-12-31', null, 'AVANS', APPROVED)), ...RATE], /cannot overlap/],
    ['oran adayı: kararı başka büronun kişisi vermiş', [RATE[0].replace(`'ONAYLANDI','@uA'`, `'ONAYLANDI','@uB'`)], /decided by a user of the office/],
    ['oran: onayı eski satıra sonradan yazma', [rate('@eski', '2026-01-01', '2026-06-30', null), `UPDATE "rate_schedule" SET "approvedById"='@uA' WHERE id='@eski'`], /approval cannot be changed/],
    ['oran: karar bekleyen adaydan satır', [proposal('@p1', 'AVANS', '2026-01-01', '2026-06-30', '@bA', 'BEKLIYOR'), rate('@r1', '2026-01-01', '2026-06-30', '@p1')], /approved proposal/],
    ['oran: başka türün adayından satır', [RATE[0], rate('@r1', '2026-01-01', '2026-06-30', '@p1', 'YASAL')], /approved proposal/],
    ['oran: çakışan iki onaylı dönem', [...RATE, proposal('@p2', 'AVANS', '2026-06-30', '2026-12-31'), rate('@r2', '2026-06-30', '2026-12-31', '@p2')], /cannot overlap/],
    ['oran adayı: başka büronun belgesi', [proposal('@p1', 'AVANS', '2026-01-01', '2026-06-30', '@bB')], /same office/],
    ['asgari giderim: aynı güne iki onaylı tutar', [MINIMUM('@m1', '2026-01-01', '2026-12-31'), MINIMUM('@m2', '2026-12-31', '2027-12-31')], /cannot overlap/],
    ...['OfficeLoss', 'UnownedExpenseTransfer', 'CollectionFxConversion', 'rate_schedule'].map((table): [string, string[], RegExp] => [`${table}: toplu boşaltma`, [`TRUNCATE "${table}"`], /cannot be truncated/]),
  ])('%s reddedilir', async (_ad, sql, reason) => {
    expect(await attempt(...sql)).toMatch(reason);
  });

  it.each<[string, string[]]>([
    ['teminat', [deposit(HELD)]],
    ['teminatın aynı gün, aynı dosyanın tahsilatıyla kapanışı', [deposit(HELD), `UPDATE "CaseSecurityDeposit" SET status='PAID_TO_CREDITOR',"closedAt"='2026-01-05',"closeReason"='r',"closedById"='@uA',"collectionId"='@tA' WHERE id='@tem'`]],
    ['makbuzla alacak seçimi', [`UPDATE "Collection" SET "designatedClaimItemId"='@kA',"designationBasis"='RECEIPT',"receiptNo"='SNT-7' WHERE id='@tA'`]],
    ['iptal edilen tahsilatın yeniden kaydı', [`UPDATE "Collection" SET "replacesCollectionId"='@tAi',"reentryReason"='r' WHERE id='@tA'`]],
    ['kur kaydının iptal işareti', [FX, `UPDATE "CollectionFxConversion" SET "reversedAt"=now() WHERE id='@fx'`]],
    ['TL borca dövizle ödeme kuru', [fx(`'@tA','@lA','2026-12-01',18,'USD','TRY',777.42,'DOVIZ_SATIS',43.19,'2026-12-01','TCMB',777.42,0,'@uA','sözleşme'`)]],
    ['giderin aynı dosyanın masraf talebiyle aktarımı', [transfer(`'@akt','@A','@gA','CLIENT','@eA','r','d','@o','@uA','@uA2'`)]],
    ['ardışık iki onaylı oran dönemi', [...RATE, proposal('@p2', 'AVANS', '2026-07-01', '2026-12-31'), rate('@r2', '2026-07-01', '2026-12-31', '@p2')]],
    ['yerine geçilen oranla aynı dönemde yeni oran', [...RATE, `UPDATE "rate_schedule" SET status='YERINE_GECILDI' WHERE id='@r1'`, proposal('@p2', 'AVANS', '2026-01-01', '2026-06-30'), rate('@r2', '2026-01-01', '2026-06-30', '@p2')]],
    ['düzeltmede kalan günlerin eski oranla sürmesi', CORRECTION()],
    ['kuraldan önceki onaylı satırın kalan günleri', [
      ...old(rate('@eski', '2026-01-01', '2026-12-31', null, 'AVANS', { ...APPROVED, annualRate: '0.4225', status: `'YERINE_GECILDI'`, calculationMethod: 'null' })),
      ...RATE, rate('@r3', '2026-07-01', '2026-12-31', '@p1', 'AVANS', { annualRate: '0.4225', sourceDocumentId: 'null', calculationMethod: `'ONCEKI_SURUMDEN'`, previousRateId: `'@eski'` }),
    ]],
    ['onaysız eski satır', [rate('@eski', '2026-01-01', '2026-06-30', null)]],
    ['aynı dosyanın tebligatına görev uyarısı', [warning('@tebA')]],
    ['aynı dosyanın 89 ihbarnamesine görev uyarısı', [warning('THIRD_PARTY:@ucA:89_1')]],
    ['büro zararı', [loss('@uA', '@uA2')]],
    ['ardışık iki asgari giderim', [MINIMUM('@m1', '2026-01-01', '2026-12-31'), MINIMUM('@m2', '2027-01-01', '2027-12-31')]],
  ])('%s yazılabilir', async (_ad, sql) => {
    expect(await attempt(...sql)).toBe('KABUL');
  });

  it('kur kaydı ve teminat dosyanın bürosu bütünüyle silinirken birlikte gider; dosya tek başına silinemez', async () => {
    expect(await attempt(deposit(HELD), `DELETE FROM "Case" WHERE id='@dA'`)).toMatch(/foreign key/);
    // Gider ve defter kayıtlarının kendi kuralları bu ölçümün dışındadır: yalnız teminatı ve kur kaydı olan ayrı büro
    const only = (sql: string) => sql.replace(/@A\b/g, '@C').replace(/@dA\b/g, '@dC').replace(/@tA\b/g, '@tC').replace(/@lA\b/g, '@lC').replace(/@uA\b/g, '@uC');
    expect(await attempt(
      `INSERT INTO "Tenant"(id,name,slug,"updatedAt") VALUES ('@C','C','@C',now())`,
      `INSERT INTO "Case"(id,"tenantId","fileNumber",type,"updatedAt") VALUES ('@dC','@C','1','GENERAL_EXECUTION',now())`,
      `INSERT INTO "Collection"(id,"tenantId","caseId",amount,type,date,"updatedAt","idempotencyKey",status) VALUES ('@tC','@C','@dC',777.43,'TAHSILAT',now(),now(),'@i9','CONFIRMED')`,
      `INSERT INTO "LedgerEntry"(id,"tenantId","caseId","entryType",amount,"updatedAt") VALUES ('@lC','@C','@dC','PAYMENT',18,now())`,
      only(deposit(HELD)), only(FX), `DELETE FROM "Tenant" WHERE id='@C'`,
    )).toBe('KABUL');
  });
});
