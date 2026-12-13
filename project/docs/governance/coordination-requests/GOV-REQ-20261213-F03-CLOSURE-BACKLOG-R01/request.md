# GOV-REQ-20261213-F03-CLOSURE-BACKLOG-R01

Proje sahibinin 13.12.2026 tarihli F03 kapanış kararı için iş listesi talebi. Karar yalnızca manuel görev yönetimi, görev geçmişi ve bağımsız ilk kontrolü kapsar. Kanıt kaynakları, GitHub birleşme kayıtları ile proje sahibinin ilettiği yerel kapanış ve Sandbox raporlarıdır. Operasyonel sonuçlar rapor kaynağıyla sınırlıdır.

Mevcut hazırlık kaydı korunur. Hedef dosyanın önceki SHA-256 özeti `e300083fd8120f55a9263ce1a7d5dbfbc270e2d730b2b8b2f8ce68e7fb5b02fe`. Talep tek bir eklemeden oluşur. Korumalı kayda uygulama ve sonuç doğrulaması ayrı adımlardır. Canlı kullanım, yeni faz ve diğer açık işlerin kapatılması kapsam dışıdır.

<!-- GOV_COORD_REQUEST_JSON_BEGIN -->
```json
{
  "schemaVersion": 1,
  "requestId": "GOV-REQ-20261213-F03-CLOSURE-BACKLOG-R01",
  "requestFingerprint": "4f6d1268337c18808daa0b49d28f7a809939535c8cc37917a39377500e9b6dda",
  "requestedBy": "OWNER",
  "createdAt": "2026-12-13T17:11:47Z",
  "baseMainSha": "ffafd5a8accc795c6343dd08b7a4bc9a39a1b9a5",
  "semanticAuthorityRef": {
    "kind": "SEMANTIC_AUTHORITY",
    "path": "project/docs/governance/decision-log.md",
    "recordId": "GOV-COORD-V2-T1-RATIFICATION",
    "evidenceSha": "ffafd5a8accc795c6343dd08b7a4bc9a39a1b9a5"
  },
  "executionGrantRef": {
    "kind": "EXECUTION_GRANT",
    "path": "project/docs/governance/coordination-execution-grants/GOV-COORD-V1-CODEX-LOCAL.md",
    "recordId": "GOV-COORD-V1-CODEX-LOCAL",
    "evidenceSha": "ffafd5a8accc795c6343dd08b7a4bc9a39a1b9a5"
  },
  "operation": {
    "type": "EXACT_APPEND_AT_DECLARED_ANCHOR",
    "changeClass": "LEVEL_2_MECHANICAL",
    "targetFile": "project/docs/governance/product-backlog.md",
    "recordIdentity": "ID: F03-GOREV-YASAM-DONGUSU-YAYIN-HAZIRLIK",
    "anchor": "Mechanical revision: GOV-REQ-20261126-F03-BACKLOG-R02 was published in #3354 but was NOT executed: its mixed CRLF payload failed the local diff whitespace gate. It is SUPERSEDED BY GOV-REQ-20261127-F03-BACKLOG-R03. The original immutable request is unchanged. This revision preserves the same ten open items and two expense backlog items; it adds no product or live authority.\n",
    "expectedOldValue": "Mechanical revision: GOV-REQ-20261126-F03-BACKLOG-R02 was published in #3354 but was NOT executed: its mixed CRLF payload failed the local diff whitespace gate. It is SUPERSEDED BY GOV-REQ-20261127-F03-BACKLOG-R03. The original immutable request is unchanged. This revision preserves the same ten open items and two expense backlog items; it adds no product or live authority.\n",
    "newValue": "\n## F03 — İşlevsel kapanış · 13.12.2026\n\n**F03 / CLOSED (sınırlı işlevsel kapsam)** — Proje sahibi manuel görev yönetimi, kayıtlı görev geçmişi ve bağımsız ilk kontrol kapsamının kapatılmasını istedi. 26.11.2026 tarihli hazırlık kaydı tarihsel olarak korunur.\n\n- Geliştirme ve entegrasyon tamamlandı. #3344–#3351 ana dala birleşti. Son ürün değişikliği 9ca1e00862f23bc321d349e73738ff21f627cd86.\n- Proje sahibinin ilettiği ağsız Sandbox raporunda 25/25 işlevsel adım, 12/12 teknik kontrol ve 60 dakika kesintisiz çalışma başarılı. Kullanıcı manuel görev yönetiminde sorun bildirmedi. Otomasyon sonuçları kullanıcı adına kabul sayılmaz.\n- Yerel kapanış raporuna göre fiziksel kurulum ve veri geçişi bağımsız olarak doğrulandı (POST145, 145/145 sağlama toplamı, 5.228 nesne, 6/6 yeniden adlandırma). İlk SOURCE R09 sonucu FAIL olarak korunur. R10 doğrulaması ayrı bir kayıttır. Test paketinin kurulu sürümle birebir eşdeğerliği bu kayıttan çıkarılamaz.\n- **Canlı kullanım kabulü AÇIK.** Son bildirilen durumda hizmetler kapalı ve bakım sürüyor. Bu karar başlatma, yeniden yayın, veri geçişi veya bakım kaldırma yetkisi vermez.\n\n### Devreden sınırlar\n\n- F03-AÇIK-1…10 ve M1/M2 için yukarıdaki sahipler ve bitiş koşulları korunur. Bu karar hiçbirini kapatmaz veya uygulamaya almaz. F03-AÇIK-10 kapsamındaki bakım ve geri dönüş koşulları geçerlidir.\n- Kişi ayrımı, kimliği ilişkilendirilmiş hesaplarla sınırlıdır. Sistem kaynaklı bütün değişikliklerin geçmişi ve otomatik görev üretimi ile dağıtımı hakkında genel kabul verilmedi.\n- F04 devri açık işler ve kontrol durumlarını, F05 devri durumları, geçmişi ve eskalasyon tüketicilerini kapsar. F04 başlatılmadı. R8 beklemede. WR01, AK-2 ve Müvekkil ve Ofis programının geneli için kapanış kararı verilmedi.\n",
    "evidenceSha": "ffafd5a8accc795c6343dd08b7a4bc9a39a1b9a5",
    "expectedResultSha256": "a349528f312474e47381512aca2648657369a9f288281aa60adb30f85b229eda"
  },
  "declaredTargetAllowlist": [
    "project/docs/governance/product-backlog.md"
  ]
}
```
<!-- GOV_COORD_REQUEST_JSON_END -->
