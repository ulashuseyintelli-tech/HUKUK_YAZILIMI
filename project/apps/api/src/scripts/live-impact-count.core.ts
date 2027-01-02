import { InterestTypeCode } from '../modules/interest-engine/types/domain.types';
import type { VerifiedRateInput } from '../modules/interest-engine/rate-schedule.service';
import { verifiedRateCatalog, type VerifiedRateType } from '../modules/interest-engine/rates/verified-rate-catalog';

/**
 * S4, S14, S51 (owner talimatı 31.12.2026): canlı etki sayımının sorguları.
 *
 * Güvence:
 * - Her ölçüt sabit bir ad ve tek bir tam sayıdır (`countSql`); ad, numara, tutar ya da kayıt kimliği çıkamaz.
 * - Dosya veritabanına bağlanmaz. `renderPsqlFile` yalnız metin üretir; sayımı yetkili kişi, ayrı izinle, psql ile koşar.
 * - Bütün sayım tek, salt okunur işlemdir ve ROLLBACK ile biter. Okunamayan kalem 0 değil BİLİNMİYOR yazılır.
 * - Eski şemada bulunmayan sütunlar `to_jsonb(satır)->>'sütun'` ile okunur: sütun yoksa boş sayılır, sorgu düşmez.
 *
 * Ölçütler üründeki kurallarla aynıdır; kaynağı her kalemin yanında yazılıdır.
 */
export interface CountItem {
  /** Kısa anahtar; çıktının ilk sütunu. */
  readonly key: string;
  readonly title: string;
  /** WITH bölümü ("WITH" sözcüğü dahil) ya da boş. */
  readonly source: string;
  /** [ölçüt adı, tek sayı döndüren "count(...) FROM ..." parçası] */
  readonly measures: ReadonlyArray<readonly [label: string, count: string]>;
}

const RATE_TYPES: ReadonlyArray<readonly [VerifiedRateType, string]> = [
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, 'avans'],
  [InterestTypeCode.LEGAL_3095, 'kanuni faiz'],
  [InterestTypeCode.TTK_1530, 'TTK 1530'],
];

/** Etkin dosya: üründeki "ACTIVE ve arşivde değil". */
const ACTIVE_CASE = `SELECT id FROM "Case" WHERE status::text = 'ACTIVE' AND NOT "isArchived"`;
/** Üründeki LIVE_LEDGER_PAYMENT: onaylı ve onaylı ters kaydı olmayan ödeme. */
const LIVE_PAYMENT = `SELECT p.* FROM "LedgerEntry" p WHERE p."entryType"::text = 'PAYMENT' AND p.status::text = 'CONFIRMED'
    AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" r WHERE r."reversesLedgerEntryId" = p.id AND r.status::text = 'CONFIRMED')`;
/** Kayıt anı UTC tutulur; takvim günü Türkiye saatiyledir. */
const day = (column: string) => `(${column} AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Istanbul')::date`;

/**
 * Tablo eski şemada yoksa boş küme döndüren okuma: ad yanlışsa bütün kalem düşmesin.
 * @remarks Çağrıldığı yerler: balanceDifference (iki tablo).
 */
const optionalTable = (table: string, key: string, value: string, type: string) => `SELECT x.k, x.v FROM XMLTABLE('/table/row' PASSING (
      SELECT CASE WHEN to_regclass('public."${table}"') IS NULL THEN '<table/>'::xml
        ELSE query_to_xml('SELECT "${key}" AS k, "${value}" AS v FROM public."${table}"', false, false, '') END)
      COLUMNS k text PATH 'k', v ${type} PATH 'v') x`;

/** Kaynak: rates/rate-table-diff.ts `diffRateTable` (satırın sorunu) ve onun oran kataloğu. */
function rateRows(catalog: readonly VerifiedRateInput[]): string {
  const values = catalog.map((rate) => `('${rate.interestType}', date '${rate.validFrom}', date '${rate.validTo}', ${rate.annualRate})`).join(',\n    ');
  return `WITH resmi(tur, a, b, oran) AS (VALUES
    ${values}),
  satir AS (
    SELECT r.id, r."interestType" AS tur, r."tenantId" AS buro, r."validFrom"::date AS a, r."validTo"::date AS b, r."annualRate" AS oran,
      least(coalesce(r."validTo"::date, 'infinity'::date), coalesce((lead(r."validFrom"::date) OVER (PARTITION BY r."tenantId", r."interestType" ORDER BY r."validFrom", r.id)) - 1, 'infinity'::date)) AS etkili_b,
      coalesce(to_jsonb(r)->>'status' = 'DOGRULANDI' AND to_jsonb(r)->>'verifiedAt' IS NOT NULL AND coalesce(to_jsonb(r)->>'approvedById', '') <> '' AND coalesce(to_jsonb(r)->>'sourceUrl', '') <> ''
        AND r."validTo"::date >= r."validFrom"::date AND r."annualRate" > 0, false) AS dogrulanmis
    FROM rate_schedule r WHERE to_jsonb(r)->>'status' IS DISTINCT FROM 'YERINE_GECILDI'
  ), denetim AS (
    SELECT s.*,
      EXISTS (SELECT 1 FROM resmi o WHERE o.tur = s.tur AND s.a <= o.b AND o.a <= coalesce(s.b, 'infinity'::date)) AS kaynakli,
      EXISTS (SELECT 1 FROM resmi o WHERE o.tur = s.tur AND s.a <= o.b AND o.a <= coalesce(s.b, 'infinity'::date) AND o.oran <> s.oran) AS urunde_farkli,
      EXISTS (SELECT 1 FROM resmi o WHERE o.tur = s.tur AND s.a <= o.b AND o.a <= greatest(s.etkili_b, s.a) AND o.oran <> s.oran) AS doneminde_farkli
    FROM satir s
  )`;
}

function rateItems(catalog: readonly VerifiedRateInput[]): CountItem[] {
  const source = rateRows(catalog);
  return [
    {
      key: 'ORAN', title: 'S4: resmî orandan farklı ya da doğrulanmamış oran satırları', source,
      measures: [
        ...RATE_TYPES.flatMap(([type, name]) => [
          [`${name}: kayıtlı satır`, `count(*) FROM denetim WHERE tur = '${type}'`],
          [`${name}: kendi döneminde resmî orandan farklı`, `count(*) FROM denetim WHERE tur = '${type}' AND doneminde_farkli`],
          [`${name}: yeni sürümün "oranı farklı" saydığı`, `count(*) FROM denetim WHERE tur = '${type}' AND urunde_farkli`],
          [`${name}: oranı aynı, doğrulama / onay bilgisi ya da bitişi yok`, `count(*) FROM denetim WHERE tur = '${type}' AND kaynakli AND NOT urunde_farkli AND NOT dogrulanmis`],
          [`${name}: dönemi için doğrulanmış oran yok`, `count(*) FROM denetim WHERE tur = '${type}' AND NOT kaynakli AND NOT dogrulanmis`],
        ] as Array<[string, string]>),
        ['farklı satırı olan büro', 'count(DISTINCT buro) FROM denetim WHERE doneminde_farkli'],
      ],
    },
    {
      key: 'ORAN_HESAP', title: 'S4: farklı oran satırını kullanmış kayıtlı faiz hesapları',
      source: `${source}, iz AS (
    SELECT l.id, l."caseId" AS dosya FROM interest_calculation_log l
    WHERE EXISTS (SELECT 1 FROM interest_segment_log g JOIN denetim s ON s.id = g."rateId" AND s.doneminde_farkli WHERE g."calculationLogId" = l.id)
  )`,
      measures: [
        ['kayıtlı faiz hesabı (0 ise aşağıdaki sayılar "etki yok" demek değildir)', 'count(*) FROM interest_calculation_log'],
        ['farklı satırı kullanmış hesap', 'count(*) FROM iz'],
        ['farklı satırı kullanmış hesabı olan dosya', 'count(DISTINCT dosya) FROM iz'],
      ],
    },
  ];
}

/** Kaynak: karar 64-A, CaseOwnership.balanceDifference; dağıtımın avans mahsubu toplama girmez (yalnız ayrılmış serbest kısmı girer). */
const balanceDifference: CountItem = {
  key: 'BAKIYE', title: 'S14: kayıtlı avans bakiyesi hareketlerin toplamından farklı',
  source: `WITH serbest AS MATERIALIZED (${optionalTable('AdvanceOffsetSplit', 'balanceLedgerId', 'freeAmount', 'numeric')}),
  sahip AS MATERIALIZED (${optionalTable('BalanceLedgerOwner', 'balanceLedgerId', 'clientId', 'text')}),
  hareket AS (
    SELECT l."caseBalanceId" AS hesap, l.currency, l.amount, l.id,
      (l.type::text = 'CREDIT' AND l.amount > 0 AND coalesce(l."postingKey", '') NOT LIKE 'advance-%' AND coalesce(l.source, '') ~ '^disposition_line(:|$)') AS mahsup
    FROM "BalanceLedger" l
  ), hesap AS (
    SELECT b.id, b."caseId" AS dosya,
      b.balance - coalesce(sum(CASE WHEN h.mahsup THEN coalesce(s.v, 0) ELSE h.amount END), 0) AS fark,
      coalesce(bool_or(NOT h.mahsup AND h.currency IS DISTINCT FROM b.currency), false) AS karisik
    FROM "CaseBalance" b LEFT JOIN hareket h ON h.hesap = b.id LEFT JOIN serbest s ON s.k = h.id GROUP BY b.id
  ), muvekkil AS (
    SELECT dosya, count(DISTINCT m) AS adet FROM (
      SELECT id AS dosya, "clientId" AS m FROM "Case" WHERE "clientId" IS NOT NULL
      UNION ALL SELECT "caseId", "clientId" FROM "CaseClient"
      UNION ALL SELECT "caseId", "clientId" FROM "ExpenseRequest" WHERE "clientId" IS NOT NULL
      UNION ALL SELECT b."caseId", o.v FROM sahip o JOIN "BalanceLedger" l ON l.id = o.k JOIN "CaseBalance" b ON b.id = l."caseBalanceId") x GROUP BY dosya
  )`,
  measures: [
    ['avans hesabı', 'count(*) FROM hesap'],
    ['birden çok para birimi karışmış hesap (fark ölçülmez)', 'count(*) FROM hesap WHERE karisik'],
    ['kayıtlı bakiye hareketlerin toplamından düşük', 'count(*) FROM hesap WHERE NOT karisik AND fark < 0'],
    ['bunlardan birden çok müvekkilli dosyada', 'count(*) FROM hesap h JOIN muvekkil m USING (dosya) WHERE NOT karisik AND fark < 0 AND m.adet > 1'],
    ['kayıtlı bakiye hareketlerin toplamından yüksek', 'count(*) FROM hesap WHERE NOT karisik AND fark > 0'],
  ],
};

/** Kaynak: accrued-interest-coverage.ts `hasUnsettledReversal` (karar 70-A) ve LIVE_LEDGER_PAYMENT. */
const incompleteReversal: CountItem = {
  key: 'IPTAL', title: 'S14 ve karar 70: eksik işlenmiş ödeme iptalleri',
  source: `WITH canli AS MATERIALIZED (${LIVE_PAYMENT}),
  geri AS MATERIALIZED (
    SELECT p.id, p."tenantId" AS t, p."caseId" AS dosya, r.id AS ters FROM "LedgerEntry" p JOIN "LedgerEntry" r ON r."reversesLedgerEntryId" = p.id AND r.status::text = 'CONFIRMED'
    WHERE p."entryType"::text = 'PAYMENT' AND p.status::text = 'CONFIRMED'
  ), kalem AS (
    SELECT DISTINCT c.id, c."tenantId" AS t, c."caseId" AS dosya, coalesce(c."collectedAmount", 0) AS tahsil
    FROM geri g JOIN "LedgerAllocation" a ON a."ledgerEntryId" = g.id
    JOIN "ClaimItem" c ON c.id = a."claimItemId" AND c."tenantId" = g.t AND c."caseId" = g.dosya AND c.status::text = 'ACTIVE'
  ), sorunlu AS (
    SELECT k.* FROM kalem k WHERE k.tahsil <> coalesce((SELECT sum(a.amount) FROM "LedgerAllocation" a JOIN "LedgerEntry" e ON e.id = a."ledgerEntryId"
      WHERE a."claimItemId" = k.id AND e."tenantId" = k.t AND e."caseId" = k.dosya AND e.status::text = 'CONFIRMED'), 0)
  ), iptal AS (SELECT id, "caseId" AS dosya FROM "Collection" WHERE status::text IN ('CANCELLED', 'REFUNDED'))`,
  measures: [
    ['geri alınmış defter ödemesi', 'count(*) FROM geri'],
    ['ters kaydında kalem dağılımı olmayan iptal', `count(*) FROM geri g WHERE EXISTS (SELECT 1 FROM "LedgerAllocation" a WHERE a."ledgerEntryId" = g.id) AND NOT EXISTS (SELECT 1 FROM "LedgerAllocation" a WHERE a."ledgerEntryId" = g.ters)`],
    ['karar 70: yeni ödemeyi bekletecek alacak kalemi', 'count(*) FROM sorunlu'],
    ['karar 70: böyle kalemi olan dosya', 'count(DISTINCT dosya) FROM sorunlu'],
    ['iptal ya da iade edilmiş tahsilat', 'count(*) FROM iptal'],
    ['bunlardan defterde hâlâ geçerli ödemesi duran', 'count(*) FROM iptal i WHERE EXISTS (SELECT 1 FROM canli p WHERE p."collectionId" = i.id)'],
    ['bunlardan dağıtımı hâlâ işlenmiş duran, elle düzeltme işareti olmayan', `count(*) FROM iptal i WHERE EXISTS (SELECT 1 FROM "CollectionDisposition" d WHERE d."collectionId" = i.id AND d.status::text = 'POSTED' AND d."manualReversalRequiredAt" IS NULL)`],
  ],
};

/** Kaynak: collection-split-check.ts `countedCollections`, `hasUnledgeredForeignPayment` (S50, S52). */
const unledgeredCollection: CountItem = {
  key: 'ESKI_TAHSILAT', title: 'S50: mahsup defterine girmemiş onaylı tahsilat',
  source: `WITH canli AS MATERIALIZED (${LIVE_PAYMENT}),
  defterli AS MATERIALIZED (SELECT DISTINCT "tenantId" AS t, "caseId" AS dosya FROM "LedgerEntry" WHERE status::text = 'CONFIRMED' AND "entryType"::text IN ('PAYMENT', 'REVERSAL')),
  etkin AS MATERIALIZED (${ACTIVE_CASE}),
  tahsilat AS MATERIALIZED (
    SELECT c.id, c."tenantId" AS t, c."caseId" AS dosya,
      coalesce(nullif(c.currency::text, ''), nullif(f.currency::text, ''), 'TRY') AS para, coalesce(nullif(f.currency::text, ''), 'TRY') AS dosya_para, to_jsonb(f)->>'fxClaimForm' AS cevrim,
      EXISTS (SELECT 1 FROM "CollectionAllocationHold" h WHERE h."collectionId" = c.id AND h.status::text = 'HELD') AS bekliyor
    FROM "Collection" c JOIN "Case" f ON f.id = c."caseId" AND f."tenantId" = c."tenantId" WHERE c.status::text = 'CONFIRMED'
  ), eksik AS MATERIALIZED (
    SELECT x.*, (x.para <> 'TRY' AND coalesce(x.cevrim, '') IN ('TAKIP_TARIHI_KURU', 'VADE_KURU')) OR x.para <> x.dosya_para AS yabanci FROM tahsilat x
    WHERE NOT x.bekliyor AND NOT EXISTS (SELECT 1 FROM canli p WHERE p."collectionId" = x.id)
  )`,
  measures: [
    ['onaylı tahsilat', 'count(*) FROM tahsilat'],
    ['bunlardan mahsubu bekletilen', 'count(*) FROM tahsilat WHERE bekliyor'],
    ['deftere girmemiş tahsilat (bekletilen hariç)', 'count(*) FROM eksik'],
    ['bunlardan dosyanın borcuyla aynı para biriminde', 'count(*) FROM eksik WHERE NOT yabanci'],
    ['bunlardan başka para biriminde', 'count(*) FROM eksik WHERE yabanci'],
    ['böyle tahsilatı olan dosya', 'count(DISTINCT dosya) FROM eksik'],
    ['bunlardan etkin dosya', 'count(DISTINCT dosya) FROM eksik WHERE dosya IN (SELECT id FROM etkin)'],
    ['defteri olan dosya: ödeme borçtan düşülmüyor', 'count(DISTINCT dosya) FROM eksik JOIN defterli USING (t, dosya)'],
  ],
};

/** Defter ödemesinin kalemlere dağılımı ve kalemdeki "tahsil edilen" tutar (LedgerAllocation ↔ ClaimItem.collectedAmount). */
const incompleteAllocation: CountItem = {
  key: 'MAHSUP', title: 'S14: eksik mahsup',
  source: `WITH canli AS MATERIALIZED (${LIVE_PAYMENT}),
  dagilim AS MATERIALIZED (
    SELECT p.id, p."caseId" AS dosya, p.amount AS tutar, coalesce((SELECT sum(a.amount) FROM "LedgerAllocation" a WHERE a."ledgerEntryId" = p.id), 0) AS kalemde,
      coalesce((SELECT sum(o.amount) FROM "CollectionOverpayment" o WHERE (o."sourceLedgerEntryId" = p.id OR (o."sourceLedgerEntryId" IS NULL AND o."collectionId" = p."collectionId")) AND o.status::text <> 'REVERSED'), 0) AS fazla
    FROM canli p
  ), kalem AS MATERIALIZED (
    SELECT c.id, c."caseId" AS dosya, coalesce(c."collectedAmount", 0) AS tahsil,
      coalesce((SELECT sum(a.amount) FROM "LedgerAllocation" a JOIN "LedgerEntry" e ON e.id = a."ledgerEntryId" WHERE a."claimItemId" = c.id AND e.status::text = 'CONFIRMED'), 0) AS defterde
    FROM "ClaimItem" c WHERE c.status::text NOT IN ('CANCELLED', 'WAIVED')
  )`,
  measures: [
    ['geçerli defter ödemesi', 'count(*) FROM dagilim'],
    ['hiçbir kaleme dağıtılmamış ve fazla ödeme de yazılmamış', 'count(*) FROM dagilim WHERE kalemde = 0 AND fazla = 0 AND tutar <> 0'],
    ['kısmen dağıtılmış: kalan kısmın kaydı yok', 'count(*) FROM dagilim WHERE kalemde + fazla > 0 AND kalemde + fazla < tutar'],
    ['ödemeden fazla dağıtılmış', 'count(*) FROM dagilim WHERE kalemde + fazla > tutar'],
    ['bu üç durumdan biri olan dosya', 'count(DISTINCT dosya) FROM dagilim WHERE kalemde + fazla <> tutar'],
    ['tahsil edilen tutarı defterdeki dağılımdan farklı alacak kalemi', 'count(*) FROM kalem WHERE tahsil <> defterde'],
    ['böyle kalemi olan dosya', 'count(DISTINCT dosya) FROM kalem WHERE tahsil <> defterde'],
  ],
};

/** Kaynak: case-status/case-close-finance-block.ts `collectionSurplusProblem` (soru 49). */
const closeBlockingLedger: CountItem = {
  key: 'KAPANIS', title: 'S14, S49: dosyanın kapanmasını durduran eski defter ödemeleri',
  source: `WITH canli AS MATERIALIZED (${LIVE_PAYMENT}),
  bagsiz AS MATERIALIZED (
    SELECT p."caseId" AS dosya, p.amount > coalesce((SELECT sum(coalesce((to_jsonb(a)->>'debtAmount')::numeric, a.amount)) FROM "LedgerAllocation" a WHERE a."ledgerEntryId" = p.id), 0) AS artan
    FROM canli p WHERE p."collectionId" IS NULL
  ), iptalli AS MATERIALIZED (
    SELECT p."caseId" AS dosya FROM canli p WHERE EXISTS (
      SELECT 1 FROM "LedgerAllocation" a JOIN "ClaimItem" c ON c.id = a."claimItemId" WHERE a."ledgerEntryId" = p.id AND a.amount > 0 AND c.status::text IN ('CANCELLED', 'WAIVED'))
  ), duran AS (SELECT dosya FROM bagsiz WHERE artan UNION SELECT dosya FROM iptalli)`,
  measures: [
    ['tahsilat kaydına bağlı olmayan geçerli defter ödemesi', 'count(*) FROM bagsiz'],
    ['bunlardan bir bölümü hiçbir alacak kalemine yazılmamış', 'count(*) FROM bagsiz WHERE artan'],
    ['iptal ya da feragat edilmiş alacak kalemine sayılı geçerli ödeme', 'count(*) FROM iptalli'],
    ['son iki nedenle kapatılamayacak dosya', 'count(*) FROM duran'],
  ],
};

/** Kaynak: R06 hazırlık sorgusu a-30 (soru 40). Numaranın yalnız dolu olup olmadığına bakılır. */
const clientLink: CountItem = {
  key: 'MUVEKKIL', title: 'S14: müvekkil bağı eksik dosyalar',
  source: `WITH eksik AS (
    SELECT f.id, f."clientId" AS m, f."tenantId" AS t FROM "Case" f
    WHERE f."clientId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "CaseClient" b WHERE b."caseId" = f.id AND b."clientId" = f."clientId")
  ), etkin AS (${ACTIVE_CASE}), nitelik AS (
    SELECT e.*, EXISTS (SELECT 1 FROM "CaseClient" b WHERE b."caseId" = e.id) AS baska_taraf,
      EXISTS (SELECT 1 FROM "CaseClient" b JOIN "Case" g ON g.id = b."caseId" AND g."tenantId" = e.t WHERE b."clientId" = e.m) AS baska_dosyada,
      coalesce(btrim(k.tckn), '') <> '' OR coalesce(btrim(k.vkn), '') <> '' OR coalesce(btrim(k."identityNo"), '') <> '' OR coalesce(btrim(k."mersisNo"), '') <> '' AS numarali
    FROM eksik e JOIN "Client" k ON k.id = e.m
  )`,
  measures: [
    ['dosya', 'count(*) FROM "Case"'],
    ['müvekkili hiç yazılmamış ve taraf kaydı olmayan dosya', 'count(*) FROM "Case" f WHERE f."clientId" IS NULL AND NOT EXISTS (SELECT 1 FROM "CaseClient" b WHERE b."caseId" = f.id)'],
    ['müvekkili yazılı, o müvekkilin taraf kaydı yok', 'count(*) FROM nitelik'],
    ['bunlardan etkin dosya', 'count(*) FROM nitelik WHERE id IN (SELECT id FROM etkin)'],
    ['bunlardan yalnız başka müvekkilin taraf kaydı olan', 'count(*) FROM nitelik WHERE baska_taraf'],
    ['kimlik numarası bu yüzden herkese maskeli kalan (en çok)', 'count(*) FROM nitelik WHERE numarali AND NOT baska_dosyada'],
  ],
};

/** Kaynak: debtor/tk212-review.ts `tk212Closed`, tebligat.service.ts `withTk212Review` (soru 25/B, 29). Adres metni karşılaştırılmaz. */
const tk21: CountItem = {
  key: 'TK21', title: 'S14: eski TK 21 kayıtları',
  source: `WITH kayit AS MATERIALIZED (
    SELECT t.id, t."caseId" AS dosya, t."tk21Type"::text AS tur, t.status::text AS durum, t."caseDebtorId" IS NULL AS bagsiz, b.type::text AS borclu,
      to_jsonb(a)->>'tk21_2Eligibility' AS karar, ${day('t."tebligSayilmaDate"')} AS sayilma, ${day('t."ilanDate"')} AS yapistirma,
      coalesce(jsonb_typeof(t.metadata #> '{service,irregular}') = 'object', false) AS usulsuz
    FROM "Tebligat" t LEFT JOIN "CaseDebtor" d ON d.id = t."caseDebtorId" LEFT JOIN "Debtor" b ON b.id = d."debtorId"
    LEFT JOIN "DebtorAddress" a ON a.id = t."addressId" WHERE t."tk21Type"::text IN ('TK_21_1', 'TK_21_2') AND t.status::text <> 'IPTAL'
  )`,
  measures: [
    ['TK 21/1 kaydı', `count(*) FROM kayit WHERE tur = 'TK_21_1'`],
    ['TK 21/2 kaydı', `count(*) FROM kayit WHERE tur = 'TK_21_2'`],
    ['TK 21/2: borçlu özel hukuk tüzel kişisi', `count(*) FROM kayit WHERE tur = 'TK_21_2' AND borclu = 'COMPANY'`],
    ['TK 21/2: adres için "uygulanamaz" kararı var', `count(*) FROM kayit WHERE tur = 'TK_21_2' AND karar = 'NOT_APPLICABLE'`],
    ['TK 21/2: adres kaydında karar yok (adres bağı olmayan dahil)', `count(*) FROM kayit WHERE tur = 'TK_21_2' AND karar IS NULL`],
    ['TK 21/2: borçlu bağı yok, borçlu türü bilinmiyor', `count(*) FROM kayit WHERE tur = 'TK_21_2' AND bagsiz`],
    ['tebliğ günü yazılmamış', 'count(*) FROM kayit WHERE sayilma IS NULL AND NOT usulsuz'],
    ['tebliğ günü yapıştırma gününden farklı', 'count(*) FROM kayit WHERE sayilma <> yapistirma AND NOT usulsuz'],
    ['yukarıdaki sorunlardan biri olan dosya', `count(DISTINCT dosya) FROM kayit WHERE (tur = 'TK_21_2' AND (borclu = 'COMPANY' OR karar IS DISTINCT FROM 'APPLICABLE' OR bagsiz)) OR (NOT usulsuz AND (sayilma IS NULL OR sayilma <> yapistirma))`],
  ],
};

/** Kaynak: claim-bucket-assembler.ts `suppressExplicitNoInterest`, `missingNoInterestAudit`; interest-rate-gate.ts `rowDeclinesInterest` (Due). */
const contradictoryInterest: CountItem = {
  key: 'CELISKILI_FAIZ', title: 'S51: "faiz işlemez" ile faiz bilgisi birlikte yazılı',
  source: `WITH kalem AS MATERIALIZED (
    SELECT c.id, c."caseId" AS dosya, c."itemType"::text = 'PRINCIPAL' AS asil,
      c."interestTypeCode" IS NOT NULL OR c."interestType" IS NOT NULL OR c."interestRate" IS NOT NULL OR c."interestStartDate" IS NOT NULL
        OR coalesce(to_jsonb(c)->>'interestStartDateProvenance', '') <> '' AS celisik,
      coalesce(btrim(to_jsonb(c)->>'noInterestReason'), '') = '' OR to_jsonb(c)->>'noInterestConfirmedById' IS NULL OR to_jsonb(c)->>'noInterestConfirmedAt' IS NULL AS denetimsiz
    FROM "ClaimItem" c WHERE c."interestAccrualStatus"::text = 'NO_INTEREST' AND c.status::text NOT IN ('CANCELLED', 'WAIVED')
  ), satir AS MATERIALIZED (
    SELECT d.id, d."caseId" AS dosya FROM "Due" d
    WHERE d."accruesInterest" = false AND (coalesce(d."interestType", '') <> '' OR d."interestTypeCode" IS NOT NULL OR d."interestRate" IS NOT NULL OR d."interestStartDate" IS NOT NULL)
  ), etkin AS (${ACTIVE_CASE}), hepsi AS (SELECT dosya FROM kalem WHERE celisik UNION SELECT dosya FROM satir)`,
  measures: [
    ['"faiz işlemez" kayıtlı alacak kalemi', 'count(*) FROM kalem'],
    ['bunlardan tür, oran ya da başlangıç da yazılı', 'count(*) FROM kalem WHERE celisik'],
    ['bunlardan asıl alacak', 'count(*) FROM kalem WHERE celisik AND asil'],
    ['asıl alacakta gerekçesi, onaylayanı ya da onay günü eksik (çelişkili olmayan)', 'count(*) FROM kalem WHERE denetimsiz AND asil AND NOT celisik'],
    ['eski alacak satırı: "faiz işlemez" ve faiz bilgisi birlikte', 'count(*) FROM satir'],
    ['çelişkili kaydı olan dosya', 'count(*) FROM hepsi'],
    ['bunlardan etkin dosya', 'count(*) FROM hepsi WHERE dosya IN (SELECT id FROM etkin)'],
  ],
};

const CONTRACT_TYPES = `('CONTRACTUAL', 'COMMERCIAL_FIXED')`;
/** Oran çizelgesinin satırları; sütun eski şemada yoksa ya da dizi değilse boştur. Günler üründeki gibi YYYY-AA-GG metniyle karşılaştırılır. */
const RATE_LINES = `jsonb_array_elements(CASE WHEN jsonb_typeof(cizelge) = 'array' THEN cizelge ELSE '[]'::jsonb END)`;

/**
 * FAIZ-1 yayın notundaki beş grup. Kaynak: claim-bucket-assembler.ts `resolveInterestConfig` (tür ve başlangıç), recorded-interest.ts
 * `PRE_FILING_START_UNCONFIRMED`, ttk1530-terms.ts `ttk1530Stop`, judgment-item-warnings.ts `judgmentFeeTypeUnconfirmed`, rate-warnings.ts
 * `contractPeriodOverlap`, rate-coverage.ts `closedContractPeriod`. Üst sınırdır: başka nedenle zaten duran kalem de sayılır.
 */
const stoppedInterest: CountItem = {
  key: 'FAIZ_DURUS', title: 'FAIZ yayın notu: yayından sonra faizi duracak ya da değişecek kalemler (en çok)',
  source: `WITH ham AS MATERIALIZED (
    SELECT c.id, c."caseId" AS dosya, c."itemType"::text AS kalem_turu, c.currency AS para, c."instrumentId" IS NOT NULL AS evrakli, coalesce(c."demandedAmount", c.amount) AS tutar,
      c.status::text NOT IN ('CANCELLED', 'WAIVED') AS istenen, coalesce(c."isVirtual", false) AS sanal, c."interestAccrualStatus"::text AS durum, c."interestTypeCode"::text AS ayrintili,
      c."interestTypeCode" IS NOT NULL OR c."interestType" IS NOT NULL AS kendi,
      coalesce(c."interestTypeCode"::text, CASE c."interestType"::text WHEN 'YASAL' THEN 'LEGAL_3095' WHEN 'TICARI' THEN 'COMMERCIAL_AVANS_3095_2_2' WHEN 'SABIT' THEN 'COMMERCIAL_FIXED' END) AS kod,
      ${day('c."interestStartDate"')}::text AS bas, ${day('c."interestEndDate"')}::text AS son, to_jsonb(c)->>'interestStartDateProvenance' AS dayanak,
      to_jsonb(c)->>'attorneyFeeBasis' AS ucret, to_jsonb(c)->>'judgmentInterestSource' AS hukum, nullif(to_jsonb(c)->'ttk1530Terms', 'null'::jsonb) AS kosul, to_jsonb(c)->'interestRateSchedule' AS cizelge
    FROM "ClaimItem" c
  ), ayar AS MATERIALIZED (
    SELECT dosya, count(DISTINCT (kod, coalesce(bas, ''))) AS adet, min(kod) AS kod, min(bas) AS bas FROM ham
    WHERE istenen AND kalem_turu IN ('INTEREST', 'PRE_INTEREST', 'POST_INTEREST') AND durum IS DISTINCT FROM 'NO_INTEREST' AND kod IS NOT NULL GROUP BY dosya
  ), ana AS MATERIALIZED (SELECT dosya, count(*) AS adet FROM ham WHERE istenen AND kalem_turu = 'PRINCIPAL' GROUP BY dosya),
  cozum AS MATERIALIZED (
    SELECT h.id, h.dosya, h.kalem_turu, h.para, h.durum, h.ayrintili, h.dayanak, h.ucret, h.hukum, h.kosul, h.cizelge, h.son, ${day('f."caseDate"')}::text AS takip,
      h.evrakli OR f.type::text = 'BOND' OR coalesce(f."subCategory"::text, '') IN ('SENET', 'KAMBIYO_SENET') AS senetli,
      CASE WHEN h.kendi THEN h.kod WHEN h.kalem_turu <> 'PRINCIPAL' THEN NULL WHEN h.bas IS NULL AND a.adet > 0 THEN CASE WHEN a.adet = 1 AND n.adet = 1 THEN a.kod END
        ELSE CASE f."interestType"::text WHEN 'YASAL' THEN 'LEGAL_3095' WHEN 'TICARI' THEN 'COMMERCIAL_AVANS_3095_2_2' WHEN 'AVANS' THEN 'COMMERCIAL_AVANS_3095_2_2' WHEN 'SABIT' THEN 'COMMERCIAL_FIXED' END END AS kod,
      coalesce(CASE WHEN h.kendi OR h.bas IS NOT NULL THEN h.bas WHEN a.adet > 0 THEN a.bas ELSE ${day('f."interestStartDate"')}::text END,
        CASE WHEN h.dayanak = 'ENFORCEMENT_PROCEEDING_DATE' THEN ${day('f."caseDate"')}::text END) AS bas
    FROM ham h JOIN "Case" f ON f.id = h.dosya LEFT JOIN ayar a ON a.dosya = h.dosya LEFT JOIN ana n ON n.dosya = h.dosya
    WHERE h.istenen AND h.tutar > 0 AND h.kalem_turu NOT IN ('INTEREST', 'PRE_INTEREST', 'POST_INTEREST') AND (h.durum = 'ACCRUES' OR (h.kalem_turu = 'PRINCIPAL' AND h.durum IS DISTINCT FROM 'NO_INTEREST'))
  ), donem AS MATERIALIZED (
    SELECT c.*, least(coalesce(c.son, '9999-12-31'), (now() AT TIME ZONE 'Europe/Istanbul')::date::text) AS bitis FROM cozum c
  ), grup AS MATERIALIZED (
    SELECT d.id, d.dosya, d.senetli,
      d.kalem_turu = 'PRINCIPAL' AND d.kod IS NOT NULL AND d.bas < d.takip AND d.dayanak IS NULL AND NOT EXISTS (
        SELECT 1 FROM ham k WHERE k.dosya = d.dosya AND k.para = d.para AND k.kalem_turu IN ('INTEREST', 'PRE_INTEREST') AND NOT k.sanal AND k.tutar > 0) AS dayanaksiz,
      d.kod = 'TTK_1530' AND d.kosul IS NULL AS kosulsuz,
      (d.kalem_turu = 'YARGILAMA_GIDERI' OR (d.kalem_turu = 'ATTORNEY_FEE' AND d.ucret = 'JUDGMENT_AWARDED')) AND d.durum = 'ACCRUES' AND d.para = 'TRY'
        AND d.ayrintili <> 'LEGAL_3095' AND coalesce(d.hukum, '') = '' AS ilam,
      d.kod IN ${CONTRACT_TYPES} AND EXISTS (
        SELECT 1 FROM ${RATE_LINES} a, ${RATE_LINES} t WHERE a->>'kind' = 'AKDI' AND t->>'kind' = 'TEMERRUT' AND coalesce(a->>'validTo', '') <> ''
          AND greatest(d.bas, left(a->>'validFrom', 10), left(t->>'validFrom', 10)) <= least(left(a->>'validTo', 10), left(nullif(t->>'validTo', ''), 10))
          AND greatest(d.bas, left(a->>'validFrom', 10), left(t->>'validFrom', 10)) < d.bitis) AS cakisan,
      d.para = 'TRY' AND d.kod NOT IN ${CONTRACT_TYPES} AND d.kod NOT LIKE 'MEVDUAT_TL_%' AND NOT EXISTS (
        SELECT 1 FROM ${RATE_LINES} r WHERE r->>'kind' = 'TEMERRUT' OR (r->>'kind' = 'AKDI' AND coalesce(r->>'validTo', '') = '')) AND EXISTS (
        SELECT 1 FROM ${RATE_LINES} r WHERE r->>'kind' = 'AKDI' AND left(r->>'validTo', 10) >= d.bas AND left(r->>'validFrom', 10) < d.bitis) AS akdi
    FROM donem d
  ), etkin AS (${ACTIVE_CASE})`,
  measures: [
    ['takipten önce başlayan, dayanağı seçilmemiş faiz', 'count(*) FROM grup WHERE dayanaksiz'],
    ['bunlardan çek ya da senede bağlı (başlangıç o kayıtla doğrulanıyorsa durmaz)', 'count(*) FROM grup WHERE dayanaksiz AND senetli'],
    ['TTK 1530 seçilmiş, koşulları yazılmamış kalem', 'count(*) FROM grup WHERE kosulsuz'],
    ['ilam vekâlet ücreti ya da yargılama gideri: yasal faizden başka tür, ilamdaki yeri yazılmamış', 'count(*) FROM grup WHERE ilam'],
    ['bitişi yazılı akdi dönemi temerrüt dönemiyle çakışan kalem', 'count(*) FROM grup WHERE cakisan'],
    ['bu dört gruptan biri olan dosya: hesap ve belge durur', 'count(DISTINCT dosya) FROM grup WHERE dayanaksiz OR kosulsuz OR ilam OR cakisan'],
    ['bunlardan etkin dosya', 'count(DISTINCT dosya) FROM grup WHERE (dayanaksiz OR kosulsuz OR ilam OR cakisan) AND dosya IN (SELECT id FROM etkin)'],
    ['AKDI-05: bitişi yazılı akdi dönemi olan, temerrüt oranı yazılmamış TL kalem: tutar değişebilir', 'count(*) FROM grup WHERE akdi'],
    ['AKDI-05: böyle kalemi olan etkin dosya', 'count(DISTINCT dosya) FROM grup WHERE akdi AND dosya IN (SELECT id FROM etkin)'],
  ],
};

/** Kalemin faiz türünün dosya kartındaki karşılığı; karşılığı yoksa NULL (kartı izler). */
const cardType = (code: string, name: string) =>
  `CASE coalesce(nullif(${code}, ''), upper(btrim(${name}))) WHEN 'LEGAL_3095' THEN 'YASAL' WHEN 'YASAL' THEN 'YASAL' WHEN 'COMMERCIAL_AVANS_3095_2_2' THEN 'TICARI' WHEN 'TTK_1530' THEN 'TICARI'
        WHEN 'TICARI' THEN 'TICARI' WHEN 'AVANS' THEN 'TICARI' WHEN 'COMMERCIAL_FIXED' THEN 'SABIT' WHEN 'CONTRACTUAL' THEN 'SABIT' WHEN 'SABIT' THEN 'SABIT' WHEN 'OZEL' THEN 'SABIT' END`;
/** Kart tutarının eşit sayılabildiği toplamlar: talep edilen / tutar × hepsi / belgeye giren × hepsi / yalnız asıl alacak satırı / kartın para birimi. */
const CARD_TOTALS = ['istenen', 'tutar']
  .flatMap((amount) => ['true', 'yazili'].flatMap((scope) => ['true', 'NOT diger', 'para = kart_para'].map((origin) => `coalesce(sum(${amount}) FILTER (WHERE ${scope} AND ${origin}), 0)`)))
  .join(', ');

/** BELGE-1 yayın notu (S28-A). Kaynak: card-claim-conflict.ts `cardClaimConflict`. */
const cardConflict: CountItem = {
  key: 'KART_KALEM', title: 'S28: dosya kartı ile alacak kalemleri çelişen, belgesi duracak dosyalar',
  source: `WITH kayit AS MATERIALIZED (
    SELECT c."caseId" AS dosya, c."itemType"::text AS tur, coalesce(c."demandedAmount", c.amount) AS istenen, c.amount AS tutar, coalesce(nullif(c.currency, ''), 'TRY') AS para,
      c.status::text NOT IN ('CANCELLED', 'WAIVED') AS yazili, c."interestAccrualStatus"::text = 'NO_INTEREST' AS faizsiz,
      EXISTS (SELECT 1 FROM "Due" d WHERE d."caseId" = c."caseId" AND d.id = c.metadata #>> '{dueSync,sourceDueId}' AND d.type::text IN ('KIRA', 'NAFAKA', 'AIDAT', 'PRIM')) AS diger,
      ${cardType('c."interestTypeCode"::text', 'c."interestType"::text')} AS kart_turu
    FROM "ClaimItem" c WHERE NOT coalesce(c."isVirtual", false)
    UNION ALL
    SELECT d."caseId", d.type::text, d.amount, d.amount, coalesce(nullif(d.currency, ''), 'TRY'), true,
      d."accruesInterest" = false AND coalesce(d."interestType", '') = '' AND d."interestTypeCode" IS NULL AND d."interestRate" IS NULL AND d."interestStartDate" IS NULL,
      d.type::text <> 'PRINCIPAL', ${cardType('d."interestTypeCode"::text', 'd."interestType"')}
    FROM "Due" d WHERE NOT EXISTS (SELECT 1 FROM "ClaimItem" c WHERE c."caseId" = d."caseId")
  ), asil AS MATERIALIZED (
    SELECT k.*, f."principalAmount" AS kart, coalesce(nullif(f.currency::text, ''), 'TRY') AS kart_para, f."interestType"::text AS kart_faizi, f.metadata->>'interestTypeSource' = 'REQUEST_EXPLICIT' AS acik
    FROM kayit k JOIN "Case" f ON f.id = k.dosya WHERE k.tur IN ('PRINCIPAL', 'KIRA', 'NAFAKA', 'AIDAT', 'PRIM') AND k.istenen > 0
  ), sonuc AS MATERIALIZED (
    SELECT dosya, coalesce(kart > 0 AND bool_or(yazili) AND kart NOT IN (${CARD_TOTALS}), false) AS tutar_farkli,
      coalesce(acik AND kart_para = 'TRY' AND kart_faizi IN ('YASAL', 'TICARI', 'SABIT') AND bool_or(yazili AND NOT faizsiz)
        AND NOT bool_or(yazili AND NOT faizsiz AND (kart_turu IS NULL OR kart_turu = kart_faizi)), false) AS faiz_farkli
    FROM asil GROUP BY dosya, kart, kart_para, kart_faizi, acik
  ), etkin AS (${ACTIVE_CASE})`,
  measures: [
    ['asıl alacağı kalemlerden farklı dosya', 'count(*) FROM sonuc WHERE tutar_farkli'],
    ['kartta açıkça seçilmiş faiz türü hiçbir kalemde olmayan dosya', 'count(*) FROM sonuc WHERE faiz_farkli'],
    ['bu iki nedenden biriyle belgesi duracak dosya', 'count(*) FROM sonuc WHERE tutar_farkli OR faiz_farkli'],
    ['bunlardan etkin dosya', 'count(*) FROM sonuc WHERE (tutar_farkli OR faiz_farkli) AND dosya IN (SELECT id FROM etkin)'],
  ],
};

/**
 * @remarks Çağrıldığı yerler: renderPsqlFile(); live-impact-count.db-gated testi.
 */
export function liveImpactCountItems(
  catalog: readonly VerifiedRateInput[] = RATE_TYPES.flatMap(([type]) => verifiedRateCatalog(type)),
): CountItem[] {
  return [...rateItems(catalog), balanceDifference, incompleteReversal, unledgeredCollection, incompleteAllocation, closeBlockingLedger, clientLink, tk21, contradictoryInterest, stoppedInterest, cardConflict];
}

const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** Kalemin tek sorgusu; her satır sabit ad ve tam sayıdır. @remarks Çağrıldığı yerler: renderPsqlFile(); testler. */
export function countSql(item: CountItem): string {
  const rows = item.measures.map(([label, count], index) => `SELECT ${index + 1} AS sira, ${quote(label)}::text AS olcut, (SELECT ${count})::bigint AS adet`);
  return `${item.source}\nSELECT ${quote(item.key)}::text AS kalem, v.olcut, v.adet FROM (\n  ${rows.join('\n  UNION ALL ')}\n) v ORDER BY v.sira`;
}

/** @remarks Çağrıldığı yerler: live-impact-count.ts. */
export function renderPsqlFile(items: readonly CountItem[] = liveImpactCountItems()): string {
  const body = items.map((item) => `\\echo '# ${item.title}'
${countSql(item)};
\\if :ERROR
\\echo ${item.key}'|BİLİNMİYOR|hata' :SQLSTATE
\\endif
`);
  return `-- CANLI ETKİ SAYIMI (S4, S14, S28, S51, karar 70 ve FAIZ yayın notundaki beş grup). src/scripts/live-impact-count.ts ile üretilir, elle değiştirilmez.
-- CANLIDA ÇALIŞTIRMAK AYRI YAZILI İZİN İSTER. Yalnız sayı döner; hiçbir şey yazmaz (salt okunur işlem, sonda ROLLBACK).
-- Kullanım: psql -X -f <bu dosya>   (bağlantı bilgisi komuta ya da kayda yazılmaz; yalnız okuma yetkili hesap yeğlenir)
-- Çıktı: kalem|ölçüt|adet. BİLİNMİYOR = okunamadı; 0 sayılmaz. Sonunda "SAYIM BİTTİ" yoksa sonuç eksiktir.
-- Küçük sayılar dosyayı tanıyana kişiyi düşündürebilir: çıktı herkese açık depoya ya da PR'a konmaz.
\\set QUIET on
\\set ON_ERROR_STOP on
\\encoding UTF8
\\set VERBOSITY sqlstate
\\set SHOW_CONTEXT never
\\pset format unaligned
\\pset fieldsep '|'
\\pset tuples_only on
\\pset pager off
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = public, pg_catalog;
\\set ON_ERROR_ROLLBACK on
\\set ON_ERROR_STOP off
${body.join('\n')}
ROLLBACK;
\\echo '# SAYIM BİTTİ'
`;
}
