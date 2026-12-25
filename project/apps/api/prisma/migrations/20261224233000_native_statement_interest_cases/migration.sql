-- FINAL R04 K3-A: para birimi basina ekstre setinde tahakkuk faizi satirinin ait oldugu dosyalar (kalici kimlik).
-- Belge metni yalniz degisebilen dosya numarasini tasir; numara degisince ya da baska dosyaya gecince satir bugunku
-- numarayla dogru dosyaya baglanamaz. Yalniz eklenen, varsayilani olan sutun: mevcut satir ve mevcut derleme etkilenmez.
-- Bos liste + belgede faiz satiri = bu sutundan once uretilmis set (uygulama numara gecmisine bakar, belirsizse listeler).
-- Degistirilemezlik mevcut "guard_native_statement_immutable" tetikleyicisiyle bu sutunu da kapsar.
ALTER TABLE "ClientStatementNativeSet" ADD COLUMN "interestCaseIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
