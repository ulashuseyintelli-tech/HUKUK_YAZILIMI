-- OWNER İZNİ OLMADAN ÇALIŞTIRILMAZ
--
-- F03 KISITLI PROFİL — isteğe bağlı EK haklar (r06j, KURULUM madde 2)
--
-- Bu dosya sürümün kurulum adımı DEĞİLDİR; hiçbir betik ve migration onu çalıştırmaz. scripts/f03-rights-r06.sql'in verdiği haklara ek
-- olarak, kısıtlı kurulumda bugün 403 (F03_ROLE_DENIED) dönen okumaları açar. Owner şu noktaların her birini bilerek onaylamalıdır:
--   1. Mahsup satırlarının (LedgerAllocation) okunması kararda KAPALI tutulmuştu; bu dosya onu açar.
--   2. Avans hareketi ve sahibi, dosya / portal belgelerinin başlığı ve masraf denetim izinin ayrıntısı uygulama rolüne okunur olur.
--   3. Elle muhasebe fişleri tutarı ve gerekçesiyle görünür. Ayrı kapatılamaz: masraf ödemesi geri alma seçenekleri aynı iki tabloyu okur.
-- Avans tutarı bu haklarla da GİZLİ kalır (owner kararı 52-A): masraf ödemesi geri alma seçenekleri ve dosyanın avans ekranı kısıtlı
-- kurulumda avansın tutarını, hareketlerini ve yetip yetmediğini göstermez; avansın hesabı için gereken mahsup ayrımı okunur yapılmaz.
-- Müvekkil ayrımı korunur: sahip okunur olunca, dosyada izinli olunmayan bir müvekkilin avans hareketi varsa dosya düzeyindeki bütün bu
-- uçlar tam kurulumdaki gibi kapanır (CLIENT_FINANCE_SCOPE_DENIED). Bu koşulu taşımayan eski bir uygulama sürümüne bu dosya uygulanmaz.
--
-- AÇILAN UÇLAR (403 iken yanıt verir; otomatik test bütün GET rotalarını tarayıp bu listeyle birebir karşılaştırır)
--   GET /expense-requests/:id/send-closure                       gönderim kapanışı
--   GET /expense-requests/:id/payments/reversal-options          masraf ödemesi geri alma seçenekleri (avans tutarı gizli)
--   GET /cases/:caseId/balance/expense-actual-summary            gerçekleşen masraf özeti
--   GET /cases/:caseId/balance/ledger                            avans hareketi ve bakiyesi olmayan dosyada boş liste; biri varsa kapalı kalır
--   GET /cases/:id/finance-summary                               mali özet
--   GET /cases/:caseId/security-deposits                         teminat listesi
--   GET /cases/:id/debtor-balances                               borçlu başına bakiye
--   GET /cases/:id/claim-liability                               borçluların alacak kalemlerinden sorumluluğu
--   GET /collections/cover/:caseId                               kapak hesabı
--   GET /collections/check-completion/:caseId                    borcun tahsilatla kapanıp kapanmadığı
--   GET /interest-engine/case/:caseId/balance                    faizli bakiye hesabı
--   GET /interest-engine/case/:caseId/balance/display            faizli bakiye görünümü
--   GET /reports/case-debt/:caseId                               dosya borç raporu
--   GET /balance-compare/case/:caseId                            iki hesabın karşılaştırması (tanı ucu; ekranı yoktur)
--   GET /accounting-journal/cases/:caseId/manual-adjustments     elle muhasebe fişleri (tutar ve gerekçe)
-- İÇERİĞİ DEĞİŞEN UÇLAR (önceden de yanıt veriyordu; "mahsup doğrulanamadı" yerine hesaplanan tutarları, tahsilatta ödemenin kurunu yazar)
--   GET /cases/:id/calculation-summary                           hesap özeti (kalan borç, faiz, vekâlet ücreti)
--   GET /interest-engine/case/:caseId/balance/display/shadow-diff   iki hesabın karşılaştırması
--   GET /cases/:id/collections                                   tahsilat listesi (çevrilmiş ödemenin kur kaydı)
-- Ayrıca çevrilmiş ödemeli dosyada hesap kaydı (kur dayanağı) yazılabilir olur ve faizli bakiye ile hesap özeti ödemenin kurunu gösterir.
--
-- Kurulum (veritabanı yöneticisiyle, f03-rights-r06.sql'den SONRA). Üç ayar tek oturumda yazılır. Çıktı dosyası geri alma betiğidir, olduğu
-- gibi çalışır; her koşuda YENİ ad verilir (psql var olan dosyanın üzerine yazar) ve hepsi saklanır:
--   psql -q -v ON_ERROR_STOP=1 -At -o ek-hak-geri-al-<tarih-saat>.sql -c "SET f03.app_role = '<uygulamanın veritabanı rolü>'" \
--        -c "SET f03.owner_izni = '<izin tarihi ve kaydı>'" -c "SET f03.ek_hak_bolum = 'OKUMA'" -f scripts/f03-rights-r06-ek.sql \
--        -c "SELECT current_setting('f03.ek_hak_geri_al')"
-- Geri alma (birden çok koşu varsa hepsinin dosyası):
--   psql -1 -v ON_ERROR_STOP=1 -f ek-hak-geri-al-<tarih-saat>.sql
--
-- Bölümler:
--   OKUMA            yukarıdaki uçlar ve çevrilmiş ödemeli dosyada hesap kaydının kur dayanağı.
--   OKUMA_VE_YAZMA   üstekiler + belge metni onayı, takvim onayı ve teminat kaydının veritabanı hakkı. Bu hak TEK BAŞINA hiçbir ekranı açmaz:
--                    uygulamanın kısıtlı profil listesi bu yazmaları ayrıca reddeder (F03_READ_ONLY; takvim onayında 409). Ürün kararı
--                    verilip o liste değişene kadar yalnız OKUMA yeterlidir.
-- Kapsam dışı: büro zararı, sahipsiz gider, mahsup ayrımı ve kur kaydının YAZILMASI. Bunlar defter zincirine yazar; bu dosya o hakkı vermez.
--
-- Hiçbir tabloda DELETE / TRUNCATE, hiçbir defter ve denetim tablosunda UPDATE vermez; rolde böyle bir hak zaten varsa hiçbir hak
-- verilmeden durur. Dosya tek deyimdir: bir denetim tutmazsa bütünüyle geri alınır. Yeniden çalıştırılabilir; ikinci koşu yeni hak vermez.
-- Geri alma listesi yalnız bu koşunun verdiği haklardır: rolde önceden bulunan hak geri alınmaz. Haklar önceki bir koşuda verilmişse çıktı
-- bunu yazar ve uyarı verir: o hakları geri alacak satırlar yalnız önceki koşunun dosyasındadır.
-- f03-rights-r06.sql yeniden çalıştırılacaksa ÖNCE geri alma deyimleri çalıştırılır; o dosya buradaki bazı tabloları kapalı ister ve durur.
DO $rights$
DECLARE
  app_role    text := nullif(current_setting('f03.app_role', true), '');
  permission  text := nullif(btrim(current_setting('f03.owner_izni', true)), '');
  section     text := nullif(current_setting('f03.ek_hak_bolum', true), '');
  -- bölüm | hak | tablo | sütunlar
  extra_rights text[] := ARRAY[
    -- Mahsup satırları: kapak, dosya borç raporu, mali özet
    'OKUMA|SELECT|LedgerAllocation|id,ledgerEntryId,claimItemId,amount,debtAmount',
    -- Masrafın denetim izi: gönderim kapanışı, geri alma seçenekleri
    'OKUMA|SELECT|ExpenseAuditLog|id,expenseRequestId,action,details,userId,createdAt',
    -- Masraf ödemesi geri alma seçenekleri: yevmiye, avans hareketi, sahibi, ters kayıt, belge seçimi
    'OKUMA|SELECT|AccountingJournalEntry|id,tenantId,caseId,currency,entryType,sourceType,sourceId,sourceAction,idempotencyKey,sourceHash,metadata,sourceOccurredAt,postedAt,postedById,reversalOfEntryId,createdAt',
    'OKUMA|SELECT|AccountingJournalLine|id,tenantId,journalEntryId,lineNo,accountCode,direction,amount,currency,caseId,clientId,caseClientId,collectionId,dispositionLineId,payoutId,offsetId,expenseRequestId,expensePaymentId,expenseApplicationId,balanceLedgerId,createdAt',
    'OKUMA|SELECT|CaseBalance|id,tenantId,caseId,balance,currency,lowThreshold,createdAt,updatedAt',
    'OKUMA|SELECT|BalanceLedger|id,tenantId,caseBalanceId,type,amount,currency,source,sourceId,entryKind,postingKey,description,createdById,createdAt',
    'OKUMA|SELECT|BalanceLedgerOwner|tenantId,balanceLedgerId,clientId',
    'OKUMA|SELECT|ExpensePaymentReversal|id,tenantId,expensePaymentId,expenseRequestId,kind,status,amount,currency,originalJournalEntryId,reversalJournalEntryId,originalBalanceLedgerId,reversalBalanceLedgerId,idempotencyKey,reason,requestedById,requestedAt,completedAt,failureCode,metadata,createdAt,updatedAt',
    'OKUMA|SELECT|CaseDocument|id,caseId,title,isGenerated,metadata,createdAt',
    'OKUMA|SELECT|PortalDocument|id,tenantId,caseId,clientId,title,status,createdAt',
    -- Teminat listesi
    'OKUMA|SELECT|CaseSecurityDeposit|id,tenantId,caseId,basis,form,amount,currency,depositedAt,depositorName,heldBy,documentNo,notes,status,closedAt,closeReason,closedById,collectionId,createdById,createdAt,updatedAt',
    -- Çevrilmiş ödemeli dosyada hesap kaydının kur dayanağı
    'OKUMA|SELECT|CollectionFxConversion|id,tenantId,caseId,collectionId,ledgerEntryId,paymentDate,paymentAmount,paymentCurrency,debtCurrency,debtAmount,rateType,rate,rateDate,rateSource,rateBasis,noRateOnPaymentDay,allocatedAmount,remainderAmount,reversedAt',
    'OKUMA_VE_YAZMA|INSERT|DocumentTextApproval|id,tenantId,textKey,version,digest,decision,fullText,note,decidedById,createdAt',
    'OKUMA_VE_YAZMA|SELECT|OwnerConfirmation|id,sequence,tenantId,subject,contentHash,content,decision,note,decidedById,decidedAt',
    'OKUMA_VE_YAZMA|INSERT|OwnerConfirmation|id,tenantId,subject,contentHash,content,decision,note,decidedById,decidedAt',
    'OKUMA_VE_YAZMA|INSERT|CaseSecurityDeposit|id,tenantId,caseId,basis,form,amount,currency,depositedAt,depositorName,heldBy,documentNo,notes,status,createdById,createdAt,updatedAt',
    'OKUMA_VE_YAZMA|UPDATE|CaseSecurityDeposit|status,closedAt,closeReason,closedById,collectionId,updatedAt'
  ];
  -- Ek hak verilse de üzerinde değiştirme hakkı bulunamayacak defter ve denetim tabloları
  ledger_tables text[] := ARRAY['LedgerAllocation', 'ExpenseAuditLog', 'AuditLog', 'AccountingJournalEntry', 'AccountingJournalLine', 'BalanceLedger', 'BalanceLedgerOwner', 'AdvanceOffsetSplit',
    'ExpensePaymentReversal', 'CollectionFxConversion', 'DocumentTextApproval', 'OwnerConfirmation'];
  sequence_name text := 'public."OwnerConfirmation_sequence_seq"';
  item          text;
  part          text[];
  target        text;
  columns       text;
  undo          text := '';
  -- Avans sahibini yalnız bu dosya okunur yapar: okunuyorsa daha önce çalıştırılmıştır
  repeated      boolean;
BEGIN
  IF permission IS NULL OR length(permission) < 10 THEN
    RAISE EXCEPTION 'F03_EK_HAK verilmedi: owner izninin tarihi ve kaydı yazılmadı. İzin yoksa bu dosya çalıştırılmaz.';
  ELSIF section IS NULL OR section NOT IN ('OKUMA', 'OKUMA_VE_YAZMA') THEN
    RAISE EXCEPTION 'F03_EK_HAK verilmedi: f03.ek_hak_bolum OKUMA ya da OKUMA_VE_YAZMA olmalı.';
  ELSIF app_role IS NULL THEN
    RAISE EXCEPTION 'F03_EK_HAK verilmedi: uygulamanın veritabanı rolü yazılmadı. Önce SET f03.app_role = ''<rol>'' çalıştırın.';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'F03_EK_HAK verilmedi: % adında bir rol yok. Önce kısıtlı uygulama rolünü açın.', app_role;
  ELSIF has_table_privilege(app_role, 'public."ClientContact"', 'DELETE') THEN
    RAISE EXCEPTION 'F03_EK_HAK verilmedi: % rolü iletişim satırlarını doğrudan silebiliyor; bu, kısıtlı uygulama rolü değildir.', app_role;
  ELSIF NOT has_column_privilege(app_role, 'public."DocumentTextApproval"', 'textKey', 'SELECT') THEN
    RAISE EXCEPTION 'F03_EK_HAK verilmedi: % rolünde sürümün kendi hakları yok. Önce f03-rights-r06.sql çalıştırın.', app_role;
  END IF;

  repeated := has_any_column_privilege(app_role, 'public."BalanceLedgerOwner"', 'SELECT');

  FOREACH item IN ARRAY extra_rights LOOP
    part := string_to_array(item, '|');
    CONTINUE WHEN part[1] <> 'OKUMA' AND part[1] <> section;
    target := format('public.%I', part[3]);
    -- Yalnız rolde olmayan sütun verilir: geri alma listesi önceden var olan hakka dokunmaz
    SELECT string_agg(format('%I', c), ', ' ORDER BY n) INTO columns
      FROM unnest(string_to_array(part[4], ',')) WITH ORDINALITY AS listed(c, n)
      WHERE NOT has_column_privilege(app_role, target, c, part[2]);
    CONTINUE WHEN columns IS NULL;
    EXECUTE format('GRANT %s (%s) ON %s TO %I', part[2], columns, target, app_role);
    undo := undo || format('REVOKE %s (%s) ON %s FROM %I;', part[2], columns, target, app_role) || chr(10);
  END LOOP;
  IF section = 'OKUMA_VE_YAZMA' AND NOT has_sequence_privilege(app_role, sequence_name, 'USAGE') THEN
    EXECUTE format('GRANT USAGE ON SEQUENCE %s TO %I', sequence_name, app_role);
    undo := undo || format('REVOKE USAGE ON SEQUENCE %s FROM %I;', sequence_name, app_role) || chr(10);
  END IF;

  -- Sonuç denetimi: fazla hak varsa deyim bütünüyle geri alınır
  FOREACH item IN ARRAY extra_rights LOOP
    target := format('public.%I', split_part(item, '|', 3));
    IF has_table_privilege(app_role, target, 'DELETE') OR has_table_privilege(app_role, target, 'TRUNCATE') THEN
      RAISE EXCEPTION 'F03_EK_HAK verilmedi: % rolünün % üzerinde silme hakkı var; bu, kısıtlı uygulama rolü değildir.', app_role, target;
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ledger_tables LOOP
    target := format('public.%I', item);
    IF has_any_column_privilege(app_role, target, 'UPDATE') OR has_table_privilege(app_role, target, 'DELETE, TRUNCATE') THEN
      RAISE EXCEPTION 'F03_EK_HAK verilmedi: % rolünün defter / denetim tablosu % üzerinde değiştirme ya da silme hakkı var.', app_role, target;
    END IF;
  END LOOP;

  IF repeated THEN
    RAISE WARNING 'F03_EK_HAK daha önce verilmiş. Bu koşunun geri alma listesi önceki hakları İÇERMEZ; önceki koşunun geri alma dosyasını saklayın.';
    undo := '-- Ek haklar daha önce verilmişti; onları geri alan satırlar burada YOKTUR, önceki koşunun geri alma dosyasındadır. O dosyayı saklayın.' || chr(10) || undo;
  END IF;
  PERFORM set_config('f03.ek_hak_geri_al', undo, false);
  RAISE NOTICE 'F03_EK_HAK (%) verildi. Uygulama rolü: %. Owner izni: %. Geri alma: %', section, app_role, permission, undo;
END
$rights$;
