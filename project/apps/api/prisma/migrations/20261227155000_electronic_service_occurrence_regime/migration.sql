-- Owner kararı 27.12.2026, soru 57 ve 71: elektronik tebliğin (TK 7/a) olgu kaydı ve ona bağlı kayıtlı süre satırı yazılabilsin.
-- Yalnız GENİŞLETİR: eski kuralın kabul ettiği her satır yine kabul edilir; eklenen tek hâl, elektronik sonuçtaki ELECTRONIC + DIRECT_DELIVERY eşidir.
-- İlanen tebliğin eşi (PUBLICATION + PUBLICATION) eski kuralda zaten vardı. Hiçbir satır değişmez; yeni sütun, enum değeri ya da hak yoktur.
--
-- GERİ ALMA (elle): aşağıdaki deyimdeki "ELECTRONIC" satırı çıkarılarak kural yeniden yazılır. Ön koşul, sonuç 0 olmalı:
--   SELECT count(*) FROM "ServiceOccurrence" WHERE "serviceRegimeCode" = 'ELECTRONIC' AND "occurrenceType" <> 'LEGACY_BASELINE';
-- 0 değilse eski kural geri konmaz (olgu kayıtları değiştirilemez ve silinemez). Geniş kural eski yazılımla da çalışır; yazılım tek başına geri alınabilir.
ALTER TABLE "ServiceOccurrence"
  DROP CONSTRAINT "occ_p04a1r2_regime_code_pairs_with_date_role_check",
  ADD CONSTRAINT "occ_p04a1r2_regime_code_pairs_with_date_role_check"
    CHECK (
      "occurrenceType" = 'LEGACY_BASELINE'
      OR ("serviceRegimeCode" IS NULL AND "serviceDateRole" IS NULL)
      OR (
        "serviceRegimeCode" IS NOT NULL AND "serviceDateRole" IS NOT NULL
        AND (
          ("serviceRegimeCode" = 'IMMEDIATE_SERVICE' AND "serviceDateRole" = 'DIRECT_DELIVERY')
          OR ("serviceRegimeCode" IN ('TK_21_1', 'TK_21_2', 'TK_20_TEMPORARY_ABSENCE') AND "serviceDateRole" = 'MUHTAR_DELIVERY')
          OR ("serviceRegimeCode" = 'PUBLICATION' AND "serviceDateRole" = 'PUBLICATION')
          OR ("serviceRegimeCode" = 'ELECTRONIC' AND "serviceDateRole" = 'DIRECT_DELIVERY' AND "occurrenceType" = 'ELECTRONIC_DELIVERY_RESULT')
        )
      )
    );
